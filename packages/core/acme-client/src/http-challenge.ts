/**
 * HTTP-01 挑战请求
 *
 * 本地预检与内置 ACME 服务共用同一套规则，避免两边对“哪些跳转可接受”的判断不一致。
 *
 * - RFC 8555 §8.3：首次请求必须是 HTTP 80 端口的 GET，应跟随重定向，忽略响应体尾部空白。
 * - CA/B Forum BR §3.2.2.4.19：最终响应必须为 2xx；仅可跟随 301/302/307/308，
 *   目标协议仅限 http/https，端口仅限授权端口。
 * - BR 的授权端口还包括 22 和 25，但 Let's Encrypt 只接受 80/443，这里取各家 CA 都接受的范围。
 */

import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import type { LookupAddress } from "node:dns";
import type { LookupFunction } from "node:net";

const REDIRECT_STATUS_CODES = [301, 302, 307, 308];
// RFC 与 BR 都没有规定次数上限，取 Let's Encrypt 公布的值
const MAX_REDIRECTS = 10;
const MAX_BODY_BYTES = 4096;
const REQUEST_TIMEOUT = 10000;

export type HttpChallengeOptions = {
    /** 待验证的域名或 IP */
    hostname: string;
    path: string;
    /** 期望的 key authorization */
    expected: string;
    /** 目标地址是否允许访问；每次跳转都会重新解析并检查，防止借跳转访问内网 */
    isAllowedAddress: (address: string) => boolean;
    httpPort?: number;
    httpsPort?: number;
    httpAgent?: http.Agent;
    httpsAgent?: https.Agent;
    log?: (message: string) => void;
};

type ChallengeResponse = {
    statusCode: number;
    location?: string;
    body: string;
};

async function resolveAllowedAddresses(url: URL, isAllowedAddress: (address: string) => boolean): Promise<LookupAddress[]> {
    // URL 中的 IPv6 带方括号，解析前需要去掉
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = await dns.promises.lookup(hostname, { all: true, verbatim: true });
    if (!addresses.length) {
        throw new Error(`域名解析失败：${hostname}`);
    }
    for (const item of addresses) {
        if (!isAllowedAddress(item.address)) {
            throw new Error(`挑战目标指向非公网地址，已拒绝请求：${hostname} -> ${item.address}`);
        }
    }
    return addresses;
}

async function readBody(res: http.IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
            throw new Error("响应内容过大");
        }
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
}

async function requestUrl(url: URL, address: LookupAddress, options: HttpChallengeOptions): Promise<ChallengeResponse> {
    // 连接固定到已检查的地址，防止 DNS 重绑定；Host 与 SNI 仍使用 URL 中的主机名
    const pinnedLookup: LookupFunction = (_hostname, lookupOptions, callback) => {
        if (lookupOptions.all) {
            callback(null, [address]);
            return;
        }
        callback(null, address.address, address.family);
    };
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT);
    const requestOptions: https.RequestOptions = {
        headers: { "User-Agent": "@certd/acme-client", Accept: "*/*" },
        lookup: pinnedLookup,
        signal,
    };

    let req: http.ClientRequest;
    if (url.protocol === "https:") {
        // 申请证书前目标可能只有自签名或过期证书，CA 跳转到 HTTPS 时同样不校验证书
        req = https.request(url, { ...requestOptions, agent: options.httpsAgent ?? false, rejectUnauthorized: false });
    } else {
        req = http.request(url, { ...requestOptions, agent: options.httpAgent ?? false });
    }

    try {
        const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
            req.on("response", resolve);
            req.on("error", reject);
            req.end();
        });
        const response: ChallengeResponse = { statusCode: res.statusCode, location: res.headers.location, body: "" };
        if (res.statusCode >= 200 && res.statusCode < 300) {
            response.body = await readBody(res);
        }
        return response;
    } catch (e) {
        if (signal.aborted) {
            throw new Error("请求超时");
        }
        throw e;
    } finally {
        req.destroy();
    }
}

function resolveRedirect(from: URL, response: ChallengeResponse, allowedPorts: number[]): URL {
    const { statusCode, location } = response;
    if (!REDIRECT_STATUS_CODES.includes(statusCode)) {
        throw new Error(`不允许的重定向状态码 ${statusCode}，仅支持 ${REDIRECT_STATUS_CODES.join("、")}`);
    }
    if (!location || !URL.canParse(location, from)) {
        throw new Error(`重定向 Location 无效：${location}`);
    }

    const target = new URL(location, from);
    let port = Number(target.port);
    if (target.protocol === "http:") {
        port = port || 80;
    } else if (target.protocol === "https:") {
        port = port || 443;
    } else {
        throw new Error(`不允许重定向到该协议，仅支持 http、https：${target.href}`);
    }
    if (!allowedPorts.includes(port)) {
        throw new Error(`不允许重定向到端口 ${port}，仅支持 ${allowedPorts.join("、")}：${target.href}`);
    }
    return target;
}

/**
 * 请求 HTTP-01 挑战文件并核对内容，不符合时抛出异常
 */
export async function fetchHttpChallenge(options: HttpChallengeOptions): Promise<void> {
    const { hostname, path, expected, isAllowedAddress, httpPort = 80, httpsPort = 443, log = () => {} } = options;

    let host = hostname;
    if (hostname.includes(":")) {
        host = `[${hostname}]`;
    }
    let url = new URL(`http://${host}:${httpPort}${path}`);

    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
        const addresses = await resolveAllowedAddresses(url, isAllowedAddress);
        let nextUrl: URL = null;
        let lastError: Error = null;

        // 多个解析地址逐个尝试；一旦某个地址给出有效跳转就沿该跳转继续，避免请求数随跳转成倍增长
        for (const address of addresses) {
            log(`正在请求 ${url.href}（${address.address}）`);
            try {
                const response = await requestUrl(url, address, options);
                const { statusCode } = response;
                if (statusCode >= 300 && statusCode < 400) {
                    nextUrl = resolveRedirect(url, response, [httpPort, httpsPort]);
                    log(`收到 ${statusCode} 重定向：${nextUrl.href}`);
                    break;
                }
                if (statusCode < 200 || statusCode >= 300) {
                    throw new Error(`响应状态码 ${statusCode}`);
                }
                if (response.body.trimEnd() !== expected) {
                    throw new Error("响应内容与 key authorization 不一致");
                }
                return;
            } catch (e) {
                lastError = new Error(`${url.href}（${address.address}）：${e.message || e.code}`);
                log(`[error] ${lastError.message}`);
            }
        }

        if (!nextUrl) {
            throw lastError;
        }
        url = nextUrl;
    }

    throw new Error(`重定向超过 ${MAX_REDIRECTS} 次`);
}
