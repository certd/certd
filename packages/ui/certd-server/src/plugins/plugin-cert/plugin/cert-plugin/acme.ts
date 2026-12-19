import * as acme from "@certd/acme-client";
import type { Challenge, ClientExternalAccountBindingOptions, UrlMapping } from "@certd/acme-client";
import { ILogger, utils } from "@certd/basic";
import { IContext } from "@certd/pipeline";
import crypto from "node:crypto";
import { IDnsProvider, IDomainParser, ISubDomainsGetter, createSm2Auth01Signature, createSm2Csr, createSm2Jwk, generateSm2PrivateKey } from "@certd/plugin-lib";
import punycode from "punycode.js";
import { IOssClient } from "../../../plugin-lib/index.js";
import { NonRetryableException } from "@certd/lib-server";
import { normalizePrivateKeyPem } from "./cert-key-reuse.js";
export async function createOrderCsr(req: {
  domains: string[];
  csrInfo?: any;
  privateKeyType?: string;
  reusePrivateKey?: string;
}): Promise<{ key: Buffer; csr: Buffer; reused: boolean }> {
  const altNames = req.domains;
  let privateKey: Buffer | null = null;
  let outputKey: Buffer | null = null;
  if (req.reusePrivateKey) {
    outputKey = Buffer.from(req.reusePrivateKey);
    // WebCrypto只接受PKCS#8；证书输出仍保留原始私钥编码
    privateKey = Buffer.from(normalizePrivateKeyPem(req.reusePrivateKey));
  }
  const privateKeyType = req.privateKeyType || "rsa_2048";
  const privateKeyArr = privateKeyType.split("_");
  const type = privateKeyArr[0];
  let size = 2048;
  if (privateKeyArr.length > 1) {
    size = parseInt(privateKeyArr[1]);
  }
  let encodingType = "pkcs8";
  if (privateKeyArr.length > 2) {
    encodingType = privateKeyArr[2];
  }
  if (privateKey == null) {
    if (type === "sm2") {
      privateKey = Buffer.from(await generateSm2PrivateKey());
    } else if (type === "ec") {
      privateKey = await acme.crypto.createPrivateEcdsaKey(`P-${size}` as any, encodingType);
    } else {
      privateKey = await acme.crypto.createPrivateRsaKey(size, encodingType);
    }
  }
  if (type === "sm2") {
    const sm2 = await createSm2Csr({
      domains: altNames,
      commonName: req.csrInfo?.commonName,
      privateKeyPem: privateKey.toString(),
    });
    return {
      key: outputKey || Buffer.from(sm2.privateKeyPem),
      csr: Buffer.from(sm2.csrPem),
      reused: !!req.reusePrivateKey,
    };
  }
  let createCsr: any = acme.crypto.createCsr;
  if (!req.reusePrivateKey && encodingType === "pkcs1") {
    // 兼容老版本
    createCsr = acme.forge.createCsr;
  }
  const csrData: any = {
    ...req.csrInfo,
    altNames,
  };
  const [key, csr] = await createCsr(csrData, privateKey);
  return { key: outputKey || Buffer.from(key), csr: Buffer.from(csr), reused: !!req.reusePrivateKey };
}

export type CnameVerifyPlan = {
  type?: string;
  domain: string;
  fullRecord: string;
  dnsProvider: IDnsProvider;
};

export type HttpVerifyPlan = {
  type: string;
  domain: string;
  httpUploader: IOssClient;
};

export type DomainVerifyPlan = {
  domain: string;
  mainDomain: string;
  type: "cname" | "dns" | "http" | "dns-persist";
  dnsProvider?: IDnsProvider;
  cnameVerifyPlan?: CnameVerifyPlan;
  httpVerifyPlan?: HttpVerifyPlan;
  dnsPersistVerifyPlan?: DnsPersistVerifyPlan;
};
export type DomainsVerifyPlan = {
  [key: string]: DomainVerifyPlan;
};

export type AcmeAccountInfo = {
  accountKey: string;
  accountUri: string;
  caType: SSLProvider | string;
  email: string;
  directoryUrl: string;
  issuer?: string;
  eab?: {
    kid?: string;
    hmacKey?: string;
    usedAt?: number;
  };
};

export type DnsPersistVerifyPlan = {
  hostRecord: string;
  recordValue: string;
  accountUri: string;
};

export type Providers = {
  dnsProvider?: IDnsProvider;
  domainsVerifyPlan?: DomainsVerifyPlan;
};

export type CertInfo = {
  crt: string; //fullchain证书
  key: string; //私钥
  csr?: string; //csr
  oc?: string; //仅证书，非fullchain证书
  ic?: string; //中间证书
  pfx?: string;
  der?: string;
  jks?: string;
  one?: string;
  p7b?: string;
  gmDual?: any;
};
export type SSLProvider = "letsencrypt" | "google" | "zerossl" | "sslcom" | "letsencrypt_staging" | "custom";
export type PrivateKeyType = "rsa_1024" | "rsa_2048" | "rsa_3072" | "rsa_4096" | "ec_256" | "ec_384" | "ec_521" | "sm2";
type AcmeEabOptions = ClientExternalAccountBindingOptions & {
  id?: number;
  accountKey?: string;
};
type AcmeServiceOptions = {
  userContext: IContext;
  logger: ILogger;
  sslProvider: SSLProvider;
  eab?: AcmeEabOptions;
  skipLocalVerify?: boolean;
  useMappingProxy?: boolean;
  reverseProxy?: string;
  privateKeyType?: PrivateKeyType;
  signal?: AbortSignal;
  maxCheckRetryCount?: number;
  userId: number;
  domainParser: IDomainParser;
  subDomainsGetter?: ISubDomainsGetter;
  waitDnsDiffuseTime?: number;
  dnsServers?: string[];
  /**
   * 自定义ACME Directory URL（sslProvider=custom 时必填，其他颁发机构缺省使用内置端点）
   */
  directoryUrl?: string;
  /** 附加到每个ACME请求的自定义头（如本地CA仅本地模式的内部凭证） */
  extraHeaders?: Record<string, string>;
  /** 第三方ACME兼容开关：目录资源是否必须与目录同源，默认true */
  strictResourceOrigin?: boolean;
  /** 第三方ACME兼容开关：最大重定向次数，默认跟随公共客户端策略 */
  maxRedirects?: number;
  /** 仅受控内网CA开启：允许挑战访问私网/回环地址 */
  allowPrivateNetworks?: boolean;
  /** 是否使用SM2账号密钥（国密ACME） */
  sm2AccountKey?: boolean;
};

export class AcmeService {
  options: AcmeServiceOptions;
  userContext: IContext;
  logger: ILogger;
  sslProvider: SSLProvider;
  skipLocalVerify = true;
  eab?: AcmeEabOptions;
  constructor(options: AcmeServiceOptions) {
    this.options = options;
    this.userContext = options.userContext;
    this.logger = options.logger;
    this.sslProvider = options.sslProvider || "letsencrypt";
    this.eab = options.eab;
    this.skipLocalVerify = options.skipLocalVerify ?? false;
    // acme.setLogger((message: any, ...args: any[]) => {
    //   this.logger.info(message, ...args);
    // });
  }

  async getAccountConfig(email: string, urlMapping: UrlMapping): Promise<any> {
    let conf = (await this.userContext.getObj(this.buildAccountKey(email))) || {};
    const eabAccountKey = this.getEabAccountPrivateKey();
    if (eabAccountKey) {
      conf = {
        ...((await this.userContext.getObj(this.buildAccessAccountKey())) || {}),
        key: eabAccountKey,
      };
    }
    if (urlMapping && urlMapping.mappings) {
      for (const key in urlMapping.mappings) {
        if (Object.prototype.hasOwnProperty.call(urlMapping.mappings, key)) {
          const element = urlMapping.mappings[key];
          if (conf.accountUrl?.indexOf(element) > -1) {
            //如果用了代理url，要替换回去
            conf.accountUrl = conf.accountUrl.replace(element, key);
          }
        }
      }
    }
    return conf;
  }

  buildAccountKey(email: string) {
    return `acme.config.${this.sslProvider}.${email}`;
  }

  buildAccessAccountKey() {
    return `acme.config.${this.sslProvider}.access.${this.eab.id}`;
  }

  getEabAccountPrivateKey() {
    if (!this.eab?.accountKey) {
      return null;
    }
    let accountKey;
    try {
      accountKey = JSON.parse(this.eab.accountKey);
    } catch {
      return this.eab.accountKey;
    }
    if (accountKey.kid !== this.eab.kid) {
      throw new Error("EAB的KID已变化，请点击刷新重新生成ACME账号私钥");
    }
    return accountKey.privateKey;
  }

  formatCreateAccountError(e: any) {
    const message = e?.message || "";
    if (message.includes("Unknown external account binding (EAB) key")) {
      return new Error(`EAB授权已失效或已过期，请重新获取EAB授权并刷新ACME账号私钥后重试。原始错误：${message}`);
    }
    return e;
  }

  async saveAccountConfig(email: string, conf: any) {
    if (this.getEabAccountPrivateKey()) {
      // userContext 跟用户走。公共 EAB 场景下这里仅作为当前用户缓存；
      // 其他用户会通过 onlyReturnExisting 用同一个账号私钥取回 accountUrl。
      await this.userContext.setObj(this.buildAccessAccountKey(), { accountUrl: conf.accountUrl });
      return;
    }
    await this.userContext.setObj(this.buildAccountKey(email), conf);
  }

  buildUrlMapping(directoryUrl: string): UrlMapping {
    let targetUrl = directoryUrl.replace("https://", "");
    targetUrl = targetUrl.substring(0, targetUrl.indexOf("/"));

    const mappings = {
      "acme-v02.api.letsencrypt.org": "le.px.certd.handfree.work",
      "dv.acme-v02.api.pki.goog": "gg.px.certd.handfree.work",
    };
    if (this.options.reverseProxy && targetUrl) {
      mappings[targetUrl] = this.options.reverseProxy;
    }
    return {
      enabled: false,
      mappings,
    };
  }

  async resolveUrlMapping(directoryUrl: string) {
    const urlMapping = this.buildUrlMapping(directoryUrl);
    // 显式配置了反向代理地址（如自定义ACME配置的 reverseProxy）时，直接启用 urlMapping，保证反代始终生效
    if (this.options.reverseProxy) {
      urlMapping.enabled = true;
      return urlMapping;
    }
    if (this.options.useMappingProxy) {
      urlMapping.enabled = true;
      return urlMapping;
    }
    const isOk = await this.testDirectory(directoryUrl);
    if (!isOk) {
      this.logger.info("测试访问失败，自动使用代理");
      urlMapping.enabled = true;
    }
    return urlMapping;
  }

  async getAcmeClient(email: string): Promise<acme.Client> {
    const directoryUrl = this.getDirectoryUrl();
    const urlMapping = await this.resolveUrlMapping(directoryUrl);
    const conf = await this.getAccountConfig(email, urlMapping);
    if (conf.key == null) {
      conf.key = await this.createNewKey();
      await this.saveAccountConfig(email, conf);
      this.logger.info(`创建新的Accountkey:${email}`);
    }

    const client = new acme.Client({
      sslProvider: this.sslProvider,
      directoryUrl: directoryUrl,
      accountKey: conf.key,
      accountUrl: conf.accountUrl,
      externalAccountBinding: this.eab,
      backoffAttempts: this.options.maxCheckRetryCount || 6,
      backoffMin: 5000,
      backoffMax: 30 * 1000,
      urlMapping,
      signal: this.options.signal,
      logger: this.logger,
      extraHeaders: this.options.extraHeaders,
      strictResourceOrigin: this.options.strictResourceOrigin,
      maxRedirects: this.options.maxRedirects,
      allowPrivateNetworks: this.options.allowPrivateNetworks,
    });

    if (conf.accountUrl == null) {
      const accountPayload = {
        termsOfServiceAgreed: true,
        contact: [`mailto:${email}`],
        externalAccountBinding: this.eab,
      };
      if (this.getEabAccountPrivateKey()) {
        try {
          // RFC 8555 的 newAccount 支持 onlyReturnExisting。
          // 使用同一个账号私钥时，CA 会返回已存在账号的 URL，不会再次消费 EAB。
          await client.createAccount({ onlyReturnExisting: true });
          conf.accountUrl = client.getAccountUrl();
          await this.saveAccountConfig(email, conf);
          return client;
        } catch (e: any) {
          this.logger.info(`未找到已存在的ACME账号，准备创建新账号:${e.message}`);
        }
      }
      try {
        await client.createAccount(accountPayload);
      } catch (e: any) {
        throw this.formatCreateAccountError(e);
      }
      conf.accountUrl = client.getAccountUrl();
      await this.saveAccountConfig(email, conf);
    }
    return client;
  }

  async getAcmeClientByAccount(account: AcmeAccountInfo): Promise<acme.Client> {
    if (!account?.accountKey || !account?.accountUri) {
      throw new Error("ACME账号信息无效，请重新生成ACME账号");
    }
    const directoryUrl = account.directoryUrl || acme.getDirectoryUrl({ sslProvider: account.caType, pkType: this.options.privateKeyType });
    const urlMapping = await this.resolveUrlMapping(directoryUrl);
    return new acme.Client({
      sslProvider: account.caType,
      directoryUrl,
      accountKey: account.accountKey,
      accountUrl: account.accountUri,
      backoffAttempts: this.options.maxCheckRetryCount || 6,
      backoffMin: 5000,
      backoffMax: 30 * 1000,
      urlMapping,
      signal: this.options.signal,
      logger: this.logger,
      extraHeaders: this.options.extraHeaders,
      strictResourceOrigin: this.options.strictResourceOrigin,
      maxRedirects: this.options.maxRedirects,
      allowPrivateNetworks: this.options.allowPrivateNetworks,
    });
  }

  /**
   * 获取ACME Directory URL：
   * 优先使用自定义 directoryUrl（自定义ACME）；缺省时使用内置颁发机构端点
   */
  getDirectoryUrl() {
    if (this.options.directoryUrl) {
      return this.options.directoryUrl;
    }
    if (this.sslProvider === "custom") {
      throw new Error("自定义ACME需要填写Directory URL");
    }
    return acme.getDirectoryUrl({ sslProvider: this.sslProvider, pkType: this.options.privateKeyType });
  }

  async createNewKey() {
    if (this.options.sm2AccountKey) {
      const key = await acme.crypto.createPrivateSm2Key();
      return key.toString();
    }
    const key = await acme.crypto.createPrivateKey(2048);
    return key.toString();
  }

  async challengeCreateFn(authz: any, keyAuthorizationGetter: (challenge: Challenge) => Promise<string>, providers: Providers) {
    this.logger.info("Triggered challengeCreateFn()");

    const fullDomain = authz.identifier.value;
    let domain = await this.options.domainParser.parse(fullDomain);
    this.logger.info("主域名为：" + domain);

    const getChallenge = (type: string) => {
      return authz.challenges.find((c: any) => c.type === type);
    };

    const doHttpVerify = async (challenge: any, httpUploader: IOssClient) => {
      const keyAuthorization = await keyAuthorizationGetter(challenge);
      this.logger.info("http校验");
      const filePath = `.well-known/acme-challenge/${challenge.token}`;
      const fileContents = keyAuthorization;
      this.logger.info(`校验 ${fullDomain} ，准备上传文件：${filePath}`);
      await httpUploader.upload(filePath, Buffer.from(fileContents));
      this.logger.info(`上传文件【${filePath}】成功`);
      return {
        challenge,
        keyAuthorization,
        httpUploader,
      };
    };

    const doDnsVerify = async (challenge: any, fullRecord: string, dnsProvider: IDnsProvider) => {
      this.logger.info("dns校验");
      const keyAuthorization = await keyAuthorizationGetter(challenge);

      let mainDomain = dnsProvider.usePunyCode() ? domain : punycode.toUnicode(domain);
      fullRecord = dnsProvider.usePunyCode() ? fullRecord : punycode.toUnicode(fullRecord);
      const recordValue = keyAuthorization;
      let hostRecord = fullRecord.replace(`${mainDomain}`, "");
      if (hostRecord.endsWith(".")) {
        hostRecord = hostRecord.substring(0, hostRecord.length - 1);
      }

      const mappingDomain = await this.options.subDomainsGetter?.getMappingDomain(mainDomain);
      if (mappingDomain) {
        this.logger.info(`使用映射域名 ${mappingDomain} 创建txt进行校验`);
        mainDomain = dnsProvider.usePunyCode() ? mappingDomain : punycode.toUnicode(mappingDomain);
        fullRecord = `_acme-challenge.${mainDomain}`;
        hostRecord = "_acme-challenge";
      }
      const recordReq = {
        domain: mainDomain,
        fullRecord,
        hostRecord,
        type: "TXT",
        value: recordValue,
      };
      this.logger.info("添加 TXT 解析记录", JSON.stringify(recordReq));
      try {
        const recordRes = await dnsProvider.createRecord(recordReq);
        this.logger.info("添加 TXT 解析记录成功", JSON.stringify(recordRes));
        return {
          recordReq,
          recordRes,
          dnsProvider,
          challenge,
          keyAuthorization,
        };
      } catch (e: any) {
        //@ts-ignore
        e.message = `[${dnsProvider?.constructor?.name}错误] ${e.message}`;
        throw e;
      }
    };

    const doDnsPersistVerify = async (challenge: any, plan: DnsPersistVerifyPlan) => {
      if (challenge == null) {
        throw new Error("该域名不支持dns-persist-01方式校验，请确认当前CA是否已开放该能力");
      }
      this.logger.info("DNS持久验证");
      challenge.expectedRecordValue = plan.recordValue;
      return {
        challenge,
        keyAuthorization: "",
      };
    };

    let dnsProvider = providers.dnsProvider;
    let fullRecord = `_acme-challenge.${fullDomain}`;

    // const origDomain = punycode.toUnicode(domain);
    const origFullDomain = punycode.toUnicode(fullDomain);

    const isIp = utils.domain.isIp(origFullDomain);
    function checkIpChallenge(type: string) {
      if (isIp) {
        throw new Error(`IP证书不支持${type}校验方式，请选择HTTP方式校验`);
      }
    }
    if (providers.domainsVerifyPlan) {
      //按照计划执行
      const domainVerifyPlan = providers.domainsVerifyPlan[origFullDomain] || providers.domainsVerifyPlan[fullDomain];
      if (domainVerifyPlan) {
        if (domainVerifyPlan.type === "dns") {
          checkIpChallenge("dns");
          dnsProvider = domainVerifyPlan.dnsProvider;
        } else if (domainVerifyPlan.type === "cname") {
          checkIpChallenge("cname");
          const cname: CnameVerifyPlan = domainVerifyPlan.cnameVerifyPlan;
          if (cname) {
            dnsProvider = cname.dnsProvider;
            fullRecord = cname.fullRecord;
            domain = await this.options.domainParser.parse(fullRecord);
          } else {
            this.logger.error(`未找到域名${fullDomain}的CNAME校验计划，请修改证书申请配置`);
          }
          if (dnsProvider == null) {
            throw new Error(`未找到域名${fullDomain}CNAME校验计划的DnsProvider，请修改证书申请配置`);
          }
        } else if (domainVerifyPlan.type === "http") {
          const plan: HttpVerifyPlan = domainVerifyPlan.httpVerifyPlan;
          if (plan) {
            const httpChallenge = getChallenge("http-01");
            if (httpChallenge == null) {
              throw new Error("该域名不支持http-01方式校验");
            }
            return await doHttpVerify(httpChallenge, plan.httpUploader);
          } else {
            throw new Error("未找到域名【" + fullDomain + "】的http校验配置");
          }
        } else if (domainVerifyPlan.type === "dns-persist") {
          checkIpChallenge("dns-persist");
          return await doDnsPersistVerify(getChallenge("dns-persist-01"), domainVerifyPlan.dnsPersistVerifyPlan);
        } else {
          throw new Error("不支持的校验类型", domainVerifyPlan.type);
        }
      } else {
        this.logger.warn(`未找到域名${fullDomain}的校验计划，使用默认的dnsProvider`);
      }
    }
    if (!dnsProvider) {
      throw new Error(`域名${fullDomain}没有匹配到任何校验方式，证书申请失败`);
    }

    const dnsChallenge = getChallenge("dns-01");
    checkIpChallenge("dns");
    return await doDnsVerify(dnsChallenge, fullRecord, dnsProvider);
  }

  /**
   * Function used to remove an ACME challenge response
   *
   * @param {object} authz Authorization object
   * @param {object} challenge Selected challenge
   * @param {string} keyAuthorization Authorization key
   * @param recordReq
   * @param recordRes
   * @param dnsProvider dnsProvider
   * @param httpUploader
   * @returns {Promise}
   */

  async challengeRemoveFn(authz: any, challenge: any, keyAuthorization: string, recordReq: any, recordRes: any, dnsProvider?: IDnsProvider, httpUploader?: IOssClient) {
    this.logger.info("执行清理");

    /* http-01 */
    const fullDomain = authz.identifier.value;
    if (challenge.type === "http-01") {
      const filePath = `.well-known/acme-challenge/${challenge.token}`;
      this.logger.info(`Removing challenge response for ${fullDomain} at file: ${filePath}`);
      await httpUploader.remove(filePath);
      this.logger.info(`删除文件【${filePath}】成功`);
    } else if (challenge.type === "dns-01") {
      const mainDomain = await this.options.domainParser.parse(fullDomain);
      const mappingDomain = await this.options.subDomainsGetter?.getMappingDomain(mainDomain);
      let removeRecordReq = recordReq;
      if (mappingDomain) {
        const mappedDomain = dnsProvider.usePunyCode() ? mappingDomain : punycode.toUnicode(mappingDomain);
        removeRecordReq = {
          ...recordReq,
          domain: mappedDomain,
          fullRecord: `_acme-challenge.${mappedDomain}`,
          hostRecord: "_acme-challenge",
        };
      }
      this.logger.info(`删除 TXT 解析记录:${JSON.stringify(removeRecordReq)} ,recordRes = ${JSON.stringify(recordRes)}`);
      try {
        await dnsProvider.removeRecord({
          recordReq: removeRecordReq,
          recordRes,
        });
        this.logger.info("删除解析记录成功");
      } catch (e) {
        this.logger.error("删除解析记录出错：", e);
        throw e;
      }
    } else if (challenge.type === "dns-persist-01") {
      this.logger.info(`DNS持久验证无需清理:${fullDomain}`);
    }
  }

  async order(options: {
    email: string;
    domains: string | string[];
    dnsProvider?: any;
    domainsVerifyPlan?: DomainsVerifyPlan;
    httpUploader?: any;
    csrInfo: any;
    privateKeyType?: string;
    profile?: string;
    preferredChain?: string;
    acmeAccount?: AcmeAccountInfo;
    reusePrivateKey?: string;
  }): Promise<CertInfo> {
    const { email, csrInfo, dnsProvider, domainsVerifyPlan, profile, preferredChain, acmeAccount } = options;
    const client: acme.Client = acmeAccount ? await this.getAcmeClientByAccount(acmeAccount) : await this.getAcmeClient(email);

    let domains = options.domains;
    const encodingDomains = [];
    for (const domain of domains) {
      encodingDomains.push(punycode.toASCII(domain));
    }
    domains = encodingDomains;

    /* Create CSR */
    const { key, csr, reused } = await createOrderCsr({
      domains,
      csrInfo,
      privateKeyType: options.privateKeyType,
      reusePrivateKey: options.reusePrivateKey,
    });
    if (reused) {
      this.logger.info("复用上次证书私钥，保持证书公钥不变");
    }

    if (dnsProvider == null && domainsVerifyPlan == null) {
      throw new Error("dnsProvider 、 domainsVerifyPlan不能都为空");
    }

    const providers: Providers = {
      dnsProvider,
      domainsVerifyPlan,
    };
    /* 自动申请证书 */
    try {
      const crt = await client.auto({
        csr,
        email: email,
        termsOfServiceAgreed: true,
        skipChallengeVerification: this.skipLocalVerify,
        challengeCreateFn: async (
          authz: acme.Authorization,
          keyAuthorizationGetter: (challenge: Challenge) => Promise<string>
        ): Promise<{ recordReq?: any; recordRes?: any; dnsProvider?: any; challenge: Challenge; keyAuthorization: string }> => {
          return await this.challengeCreateFn(authz, keyAuthorizationGetter, providers);
        },
        challengeRemoveFn: async (authz: acme.Authorization, challenge: Challenge, keyAuthorization: string, recordReq: any, recordRes: any, dnsProvider: IDnsProvider, httpUploader: IOssClient): Promise<any> => {
          return await this.challengeRemoveFn(authz, challenge, keyAuthorization, recordReq, recordRes, dnsProvider, httpUploader);
        },
        signal: this.options.signal,
        profile,
        preferredChain,
        waitDnsDiffuseTime: this.options.waitDnsDiffuseTime,
        dnsServers: this.options.dnsServers,
      });

      const crtString = crt.toString();
      const cert: CertInfo = {
        crt: crtString,
        key: key.toString(),
        csr: csr.toString(),
      };
      /* Done */
      this.logger.debug(`CSR:\n${cert.csr}`);
      this.logger.debug(`Certificate:\n${cert.crt}`);
      this.logger.info("证书申请成功");
      return cert;
    } catch (e) {
      const message = e?.message;
      const REDUNDANT_WILDCARD_DOMAIN_ERROR = "redundant with a wildcard domain in the same request";
      if (message != null && message.indexOf(REDUNDANT_WILDCARD_DOMAIN_ERROR) >= 0) {
        throw new NonRetryableException(`通配符域名已经包含了普通域名，请删除其中一个（${message}）`);
      }
      throw e;
    }
  }

  /**
   * 国密双证书 Order 自动编排：标准签名 Order + 加密 Order（auth-01 + KMC 信封）。
   * 仅适用于支持 SM2 双证书扩展的 ACME 服务端。
   */
  async orderDual(options: {
    email: string;
    domains: string | string[];
    dnsProvider?: any;
    domainsVerifyPlan?: DomainsVerifyPlan;
    csrInfo?: any;
    reusePrivateKey?: string;
  }): Promise<CertInfo> {
    let domains = options.domains;
    if (typeof domains === "string") {
      domains = domains.split(",");
    }
    const encodingDomains = domains.map(domain => punycode.toASCII(domain));
    const signatureKeyPem = options.reusePrivateKey || (await generateSm2PrivateKey());
    const authKey = createSm2Jwk(signatureKeyPem);

    // 1. 先完成签名证书 Order，服务端会校验签名证书存在且公钥与 authKey 匹配
    const signatureCert = await this.order({
      email: options.email,
      domains: encodingDomains,
      dnsProvider: options.dnsProvider,
      domainsVerifyPlan: options.domainsVerifyPlan,
      csrInfo: options.csrInfo || {},
      privateKeyType: "sm2",
      reusePrivateKey: signatureKeyPem,
    });

    const client: acme.Client = await this.getAcmeClient(options.email);
    const identifiers = encodingDomains.map(domain => ({
      type: utils.domain.isIp(domain) ? "ip" : "dns",
      value: domain,
    }));
    const encryptionOrder = await client.createOrder({
      identifiers,
      authKey,
      includeEnvelope: true,
    });

    const authzs = await client.getAuthorizations(encryptionOrder);
    const providers: Providers = {
      dnsProvider: options.dnsProvider,
      domainsVerifyPlan: options.domainsVerifyPlan,
    };
    const accountJwk = (client as any).http.getJwk();
    const accountThumbprint = crypto.createHash("sha256").update(JSON.stringify(accountJwk)).digest("base64url");

    for (const authz of authzs) {
      const auth01Challenge = authz.challenges.find((item: any) => item.type === "auth-01");
      if (auth01Challenge) {
        const authSignature = await createSm2Auth01Signature({
          privateKeyPem: signatureKeyPem,
          challengeUrl: auth01Challenge.url,
          token: auth01Challenge.token,
          accountThumbprint,
        });
        await client.completeChallenge(auth01Challenge, { authSignature });
        await client.waitForValidStatus(auth01Challenge, "auth-01");
        continue;
      }
      const created: any = await this.challengeCreateFn(authz, (challenge: any) => client.getChallengeKeyAuthorization(challenge), providers);
      try {
        await client.completeChallenge(created.challenge);
        await client.waitForValidStatus(created.challenge);
      } finally {
        await this.challengeRemoveFn(authz, created.challenge, created.keyAuthorization, created.recordReq, created.recordRes, created.dnsProvider, created.httpUploader);
      }
    }

    let order = await client.getOrder(encryptionOrder);
    if (order.status === "ready") {
      order = await client.finalizeOrder(order, null);
    }
    await client.waitForValidStatus(order, "dual-encryption");
    const latestOrder = await client.getOrder(encryptionOrder);
    const encryptionCert = await client.getCertificate(latestOrder);
    const encryptionCertPem = encryptionCert.toString();
    const envelopeValue = latestOrder.envelope || order.envelope;
    if (!envelopeValue) {
      throw new Error("加密证书Order未返回数字信封");
    }
    const serialOf = (certPem: string) => {
      try {
        return new crypto.X509Certificate(certPem).serialNumber;
      } catch (e) {
        return undefined;
      }
    };
    return {
      ...signatureCert,
      gmDual: {
        pairId: latestOrder.url,
        signature: {
          crt: signatureCert.crt,
          key: signatureCert.key,
          serialNumber: serialOf(signatureCert.crt),
        },
        encryption: {
          crt: encryptionCertPem,
          serialNumber: serialOf(encryptionCertPem),
          envelope: envelopeValue,
        },
      },
    };
  }

  /**
   * 吊销证书
   *
   * 优先使用ACME账号私钥签名吊销请求（RFC 8555 §7.6 方式一）；
   * 未提供ACME账号时，使用证书私钥签名吊销请求（RFC 8555 §7.6 方式二），此时无需账号信息。
   */
  async revokeCert(req: { cert: CertInfo; acmeAccount?: AcmeAccountInfo }) {
    const { cert, acmeAccount } = req;
    if (!cert?.crt) {
      throw new Error("证书内容为空，无法吊销");
    }
    if (acmeAccount) {
      // 方式一：使用ACME账号私钥签名
      const client = await this.getAcmeClientByAccount(acmeAccount);
      await client.revokeCertificate(cert.crt);
      this.logger.info("证书吊销成功（ACME账号方式）");
      return;
    }
    // 方式二：使用证书私钥签名
    if (!cert.key) {
      throw new Error("证书私钥为空，无法使用证书私钥方式吊销，请先在该流水线中配置ACME账号");
    }
    const directoryUrl = this.getDirectoryUrl();
    const urlMapping = await this.resolveUrlMapping(directoryUrl);
    const client = new acme.Client({
      sslProvider: this.sslProvider,
      directoryUrl,
      accountKey: cert.key,
      urlMapping,
      logger: this.logger,
      extraHeaders: this.options.extraHeaders,
      strictResourceOrigin: this.options.strictResourceOrigin,
      maxRedirects: this.options.maxRedirects,
      allowPrivateNetworks: this.options.allowPrivateNetworks,
    });
    // 使用证书私钥签名吊销请求（JWS header 携带证书公钥 jwk，而非账号 kid）
    await client.revokeCertificate(cert.crt, {}, { includeJwsKid: false });
    this.logger.info("证书吊销成功（证书私钥方式）");
  }

  buildCommonNameByDomains(domains: string | string[]): {
    commonName?: string;
    altNames: string[] | undefined;
  } {
    if (typeof domains === "string") {
      domains = domains.split(",");
    }
    if (domains.length === 0) {
      throw new Error("domain can not be empty");
    }

    return {
      // commonName,
      altNames: domains,
    };
  }

  private async testDirectory(directoryUrl: string) {
    try {
      await utils.http.request({
        url: directoryUrl,
        method: "GET",
        timeout: 10000,
      });
    } catch (e) {
      this.logger.error(`${directoryUrl}，测试访问失败`, e.message);
      return false;
    }
    this.logger.info(`${directoryUrl}，测试访问成功`);
    return true;
  }
}
