// @ts-nocheck
export class CancelError extends Error {
    constructor(message) {
        super(message);
        this.name = 'CancelError';
    }
}

/**
 * 要求全部授权已为 valid（预验证）时，存在未通过的授权
 * domains 为未通过的域名，泛域名以 *.example.com 形式列出
 */
export class AuthorizationNotValidError extends Error {
    domains: string[];
    reasons: string[];
    /**
     * reasons 为颁发机构给出的原因，每项形如「域名：说明（问题类型）」，取不到时为空
     */
    constructor(domains: string[], reasons: string[] = []) {
        let message = `以下域名的授权不是 valid 状态：${domains.join(", ")}`;
        if (reasons.length > 0) {
            message = `${message}；颁发机构给出的原因：${reasons.join("；")}`;
        }
        super(message);
        this.name = 'AuthorizationNotValidError';
        this.domains = domains;
        this.reasons = reasons;
    }
}

/**
 * 提交签发（finalize）被颁发机构限流，且在同一订单上的重试已用尽
 */
export class FinalizeRateLimitedError extends Error {
    retries: number;
    detail?: string;
    /** 最后一次限流响应中的 ACME 问题类型 */
    type?: string;
    constructor(retries: number, detail?: string, cause?: any) {
        let message = `提交签发被颁发机构限流（HTTP 429），已在同一订单上重试 ${retries} 次仍被限流`;
        if (detail) {
            message = `${message}：${detail}`;
        }
        super(message);
        this.name = 'FinalizeRateLimitedError';
        this.retries = retries;
        this.detail = detail;
        this.type = cause?.response?.data?.type;
        this.cause = cause;
    }
}

/**
 * 颁发机构以非预期状态码响应 ACME 请求：message 与以往一致为颁发机构给出的原因，
 * 另带上 HTTP 状态码与 ACME 问题类型（RFC 8555 §6.7），供调用方区分失败类别
 */
export class AcmeApiError extends Error {
    status: number;
    type?: string;
    detail?: string;
    constructor(message: string, status: number, type?: string, detail?: string) {
        super(message);
        this.name = 'AcmeApiError';
        this.status = status;
        this.type = type;
        this.detail = detail;
    }
}
