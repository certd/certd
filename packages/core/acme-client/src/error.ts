// @ts-nocheck
export class CancelError extends Error {
    constructor(message) {
        super(message);
        this.name = 'CancelError';
    }
}

/** 要求全部授权已为 valid（预验证）时存在未通过授权 */
export class AuthorizationNotValidError extends Error {
    domains: string[];
    reasons: string[];
    constructor(domains: string[], reasons: string[] = []) {
        const suffix = reasons.length > 0 ? `；颁发机构给出的原因：${reasons.join("；")}` : "";
        super(`以下域名的授权不是 valid 状态：${domains.join(", ")}${suffix}`);
        this.name = 'AuthorizationNotValidError';
        this.domains = domains;
        this.reasons = reasons;
    }
}

/** 提交签发（finalize）被限流且同一订单重试用尽 */
export class FinalizeRateLimitedError extends Error {
    retries: number;
    detail?: string;
    type?: string;
    constructor(retries: number, detail?: string, cause?: any) {
        const suffix = detail ? `：${detail}` : "";
        super(`提交签发被颁发机构限流（HTTP 429），已在同一订单上重试 ${retries} 次仍被限流${suffix}`);
        this.name = 'FinalizeRateLimitedError';
        this.retries = retries;
        this.detail = detail;
        this.type = cause?.response?.data?.type;
        this.cause = cause;
    }
}

/** 颁发机构以非预期状态码响应 ACME 请求，保留状态码与问题类型（RFC 8555 §6.7） */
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
