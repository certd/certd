// @ts-nocheck
/**
 * ACME challenge verification
 */

import dnsSdk from "dns"
import net from 'net'
import https from 'https'
import { log as defaultLog } from './logger.js'
import axios from './axios.js'
import * as util from './util.js'
import { isPublicUnicastIp } from './util.js'
import { isAlpnCertificateAuthorizationValid } from './crypto/index.js'
import { getDnsPersistCandidateDomains, matchDnsPersistRecord, parseDnsPersistRecord } from './dns-persist.js'
import { utils } from '@certd/basic'

const dns = dnsSdk.promises

// 管理员可按当前部署环境全局开关权威 DNS 查询（例如内网环境可能无法访问权威服务器）。
let walkFromAuthoritative = true
export function setWalkFromAuthoritative(value = true) {
    // 这是进程级配置，修改后影响后续所有 ACME DNS-01 本地校验。
    walkFromAuthoritative = value
}

export function createChallengeFn(opts = {}) {
    const logger = opts?.logger || { info: defaultLog, error: defaultLog, warn: defaultLog, debug: defaultLog }

    const log = function (...args) {
        logger.info(...args)
    }

    /**
 * Verify ACME HTTP challenge
 *
 * https://datatracker.ietf.org/doc/html/rfc8555#section-8.3
 *
 * @param {object} authz Identifier authorization
 * @param {object} challenge Authorization challenge
 * @param {string} keyAuthorization Challenge key authorization
 * @param {string} [suffix] URL suffix
 * @returns {Promise<boolean>}
 */

    async function verifyHttpChallenge(authz, challenge, keyAuthorization, suffix = `/.well-known/acme-challenge/${challenge.token}`) {

        async function doQuery(challengeUrl, pinned) {
            log(`正在测试请求 ${challengeUrl} `)
            /* May redirect to HTTPS with invalid/self-signed cert - https://letsencrypt.org/docs/challenge-types/#http-01-challenge */
            const httpsAgent = new https.Agent({ rejectUnauthorized: false });

            log(`Sending HTTP query to ${authz.identifier.value}, suffix: ${suffix}, port: ${httpPort}`);
            let data = ""
            try {
                // 固定到已校验的公网IP，防止DNS重绑定；拒绝私网/保留地址目标
                const resp = await axios.get(challengeUrl, { httpsAgent, lookup: pinned, maxRedirects: opts.maxRedirects });
                data = (resp.data || '').replace(/\s+$/, '');
            } catch (e) {
                log(`[error] HTTP request error from ${authz.identifier.value}`, e.message);
                return false
            }

            if (!data || (data !== keyAuthorization)) {
                log(`[error] Authorization not found in HTTP response from ${authz.identifier.value}`);
                return false
            }
            return true

        }

        const httpPort = axios.defaults.acmeSettings.httpChallengePort || 80;
        let host = authz.identifier.value;
        if (utils.domain.isIpv6(host)) {
            host = `[${host}]`;
        }
        const pinned = await resolvePublicPinnedLookup(authz.identifier.value, log, opts.allowPrivateNetworks === true);
        const challengeUrl = `http://${host}:${httpPort}${suffix}`;

        if (!await doQuery(challengeUrl, pinned)) {
            const httpsPort = axios.defaults.acmeSettings.httpsChallengePort || 443;
            const httpsChallengeUrl = `https://${host}:${httpsPort}${suffix}`;
            const res = await doQuery(httpsChallengeUrl, pinned)
            if (!res) {
                throw new Error(`[error] 验证失败，请检查以上测试url是否可以正常访问`);
            }
        }


        log(`Key authorization match for ${challenge.type}/${authz.identifier.value}, ACME challenge verified`);
        return true;
    }

    /**
     * Walk DNS until TXT records are found
     */

    async function walkDnsChallengeRecord(recordName, resolver = dns, deep = 0) {

        let records = [];

        const isAuthoritative = resolver === dns
        /* Resolve TXT records */
        try {
            log(`检查域名 ${recordName} 的TXT记录(from ${isAuthoritative ? '本地DNS' : '权威DNS服务器'})`);
            const txtRecords = await resolver.resolveTxt(recordName);
            if (txtRecords && txtRecords.length) {
                log(`找到 ${txtRecords.length} 条 TXT记录（ ${recordName}）`);
                log(`TXT records: ${JSON.stringify(txtRecords)}`);
                // 一条TXT可由多个字符串组成，需拼接后作为一条记录处理
                const recordTexts = txtRecords.map((chunks) => chunks.join(''));
                records = records.concat(recordTexts);
            }
        } catch (e) {
            log(`解析 TXT 记录出错, ${recordName} :${e.message}`);
        }

        /* Resolve CNAME record first */
        try {
            log(`检查是否存在CNAME映射: ${recordName}`);
            const cnameRecords = await resolver.resolveCname(recordName);

            if (cnameRecords.length) {
                const cnameRecord = cnameRecords[0];
                log(`已找到${recordName}的CNAME记录，将检查: ${cnameRecord}`);
                let res = await walkTxtRecord(cnameRecord, deep + 1);
                if (res && res.length) {
                    log(`从CNAME中找到TXT记录: ${JSON.stringify(res)}`);
                    records = records.concat(...res);
                }
            } else {
                log(`没有CNAME映射（${recordName}）`);
            }
        } catch (e) {
            log(`检查CNAME出错（${recordName}） :${e.message}`);
        }
        return records
    }

    async function walkTxtRecord(recordName, deep = 0) {
        if (deep > 5) {
            log(`walkTxtRecord too deep (#${deep}) , skip walk`)
            return []
        }

        const txtRecords = []
        try {
            /* Default DNS resolver first */
            const localResolver = opts.dnsServers?.length ? ((await util.createCustomResolver(opts.dnsServers, log)) || dns) : dns;
            log('从本地DNS服务器获取TXT解析记录');
            const res = await walkDnsChallengeRecord(recordName, localResolver, deep);
            if (res && res.length > 0) {
                for (const item of res) {
                    txtRecords.push(item)
                }
            }

        } catch (e) {
            log(`本地获取TXT解析记录失败:${e.message}`)
        }

        if (walkFromAuthoritative !==false) {
            try {
                /* Authoritative DNS resolver */
                log(`从域名权威服务器获取TXT解析记录`);
                const authoritativeResolver = await util.getAuthoritativeDnsResolver(recordName, log, opts.dnsServers, opts.allowPrivateNetworks === true);
                const res = await walkDnsChallengeRecord(recordName, authoritativeResolver, deep);
                if (res && res.length > 0) {
                    for (const item of res) {
                        txtRecords.push(item)
                    }
                }
            } catch (e) {
                log(`权威服务器获取TXT解析记录失败:${e.message}`)
            }
        }else{
            log(`跳过从权威服务器获取TXT解析记录`);
        }


        if (txtRecords.length === 0) {
            throw new Error(`没有找到TXT解析记录（${recordName}），请稍后重试`);
        }
        return txtRecords;
    }

    /**
     * Verify ACME DNS challenge
     *
     * https://datatracker.ietf.org/doc/html/rfc8555#section-8.4
     *
     * @param {object} authz Identifier authorization
     * @param {object} challenge Authorization challenge
     * @param {string} keyAuthorization Challenge key authorization
     * @param {string} [prefix] DNS prefix
     * @returns {Promise<boolean>}
     */

    async function verifyDnsChallenge(authz, challenge, keyAuthorization, prefix = '_acme-challenge.') {
        const recordName = `${prefix}${authz.identifier.value}`;
        log(`本地校验TXT记录）: ${recordName}`);
        let recordValues = await walkTxtRecord(recordName, 0, walkFromAuthoritative);
        //去重
        recordValues = [...new Set(recordValues)];
        log(`DNS查询成功, 找到 ${recordValues.length} 条TXT记录：${recordValues}`);
        if (!recordValues.length || !recordValues.includes(keyAuthorization)) {
            const err = `没有找到需要的DNS TXT记录: ${recordName}，期望:${keyAuthorization},结果:${recordValues}`
            throw new Error(err);
        }

        log(`关键授权匹配成功（${challenge.type}/${recordName}）:${keyAuthorization}，校验成功， ACME challenge verified`);
        return true;
    }

    /**
     * 查找可用于指定域名的DNS持久验证TXT记录，从同级域名开始逐级向上，直到可注册主域名
     *
     * draft-ietf-acme-dns-persist-01 第5、6节：用于泛域名或子域名时，记录必须带 policy=wildcard。
     *
     * @param {object} req
     * @param {string} req.domain 待验证域名
     * @param {boolean} req.wildcard 是否申请该域名的泛域名证书
     * @param {string[]} req.issuerDomainNames 可接受的签发方域名
     * @param {string} req.accountUri ACME账号地址
     * @returns {Promise<{recordName: string|null, coversSubdomains: boolean, rejectReasons: string[]}>} 未找到时 recordName 为 null
     */
    async function findDnsPersistRecord({ domain, wildcard, issuerDomainNames, accountUri }) {
        const candidateDomains = getDnsPersistCandidateDomains(domain);
        const rejectReasons = [];
        for (const candidateDomain of candidateDomains) {
            const recordName = `_validation-persist.${candidateDomain}`;
            log(`本地校验DNS持久验证TXT记录: ${recordName}`);
            let recordValues = [];
            try {
                recordValues = await walkTxtRecord(recordName);
            } catch (e) {
                log(e.message);
            }

            let matched = false;
            let coversSubdomains = false;
            for (const recordValue of new Set(recordValues)) {
                const result = matchDnsPersistRecord(recordValue, { issuerDomainNames, accountUri });
                if (result.matched) {
                    matched = true;
                    coversSubdomains = coversSubdomains || result.coversSubdomains;
                } else {
                    rejectReasons.push(`${recordName}:${result.reason}`);
                }
            }

            const isParentDomain = candidateDomain !== candidateDomains[0];
            const requiresWildcardPolicy = wildcard || isParentDomain;
            if (matched && (coversSubdomains || !requiresWildcardPolicy)) {
                return { recordName, coversSubdomains, rejectReasons };
            }
            if (matched) {
                rejectReasons.push(`${recordName}:记录缺少policy=wildcard，不能用于泛域名或子域名`);
            }
        }
        return { recordName: null, coversSubdomains: false, rejectReasons };
    }

    async function verifyDnsPersistChallenge(authz, challenge) {
        const domain = authz.identifier.value;
        // 优先使用CA在挑战中给出的签发方和账号，缺失时（部分CA未实现）取Certd记录中的值
        let issuerDomainNames = challenge['issuer-domain-names'];
        let accountUri = challenge.accounturi;
        if (!issuerDomainNames || !accountUri) {
            const expectedRecord = parseDnsPersistRecord(challenge.expectedRecordValue || '');
            issuerDomainNames = issuerDomainNames || [expectedRecord.issuerDomainName];
            accountUri = accountUri || expectedRecord.accountUri;
        }

        const result = await findDnsPersistRecord({ domain, wildcard: authz.wildcard === true, issuerDomainNames, accountUri });
        if (!result.recordName) {
            const reasons = result.rejectReasons.join('；') || '没有TXT记录';
            throw new Error(`没有找到可用的DNS持久验证TXT记录: ${domain}（已检查同级及上级域名），请稍后重试，原因:${reasons}`);
        }
        log(`DNS持久验证记录匹配成功（${challenge.type}/${result.recordName}）`);
        return true;
    }

    /**
     * Verify ACME TLS ALPN challenge
     *
     * https://datatracker.ietf.org/doc/html/rfc8737
     *
     * @param {object} authz Identifier authorization
     * @param {object} challenge Authorization challenge
     * @param {string} keyAuthorization Challenge key authorization
     * @returns {Promise<boolean>}
     */

    async function verifyTlsAlpnChallenge(authz, challenge, keyAuthorization) {
        const tlsAlpnPort = axios.defaults.acmeSettings.tlsAlpnChallengePort || 443;
        const host = authz.identifier.value;
        log(`Establishing TLS connection with host: ${host}:${tlsAlpnPort}`);

        const certificate = await util.retrieveTlsAlpnCertificate(host, tlsAlpnPort, undefined, opts.allowPrivateNetworks === true);
        log('Certificate received from server successfully, matching key authorization in ALPN');

        if (!isAlpnCertificateAuthorizationValid(certificate, keyAuthorization)) {
            throw new Error(`Authorization not found in certificate from ${authz.identifier.value}`);
        }

        log(`Key authorization match for ${challenge.type}/${authz.identifier.value}, ACME challenge verified`);
        return true;
    }

    return {
        challenges: {
            'http-01': verifyHttpChallenge,
            'dns-01': verifyDnsChallenge,
            'dns-persist-01': verifyDnsPersistChallenge,
            'tls-alpn-01': verifyTlsAlpnChallenge,
        },
        walkTxtRecord,
        walkDnsChallengeRecord,
        findDnsPersistRecord,
    }

}



// createChallengeFn({logger:{info:console.log}}).walkDnsChallengeRecord("handfree.work")


/** 解析目标全部地址并校验公网性，返回固定到首个合格地址的lookup（防DNS重绑定）。 */
export async function resolvePublicPinnedLookup(hostname, logger = defaultLog, allowPrivateNetworks = false) {
    const addresses = await dns.lookup(hostname, { all: true, verbatim: true });
    if (!addresses.length) {
        throw new Error(`[error] 域名解析失败：${hostname}`);
    }
    for (const item of addresses) {
        if (!allowPrivateNetworks && !isPublicUnicastIp(item.address)) {
            throw new Error(`[error] 挑战目标指向非公网地址，已拒绝预检：${hostname} -> ${item.address}`);
        }
    }
    const first = addresses[0];
    return (hostname2, options, callback) => {
        const family = first.family;
        callback(null, first.address, family);
    };
}
