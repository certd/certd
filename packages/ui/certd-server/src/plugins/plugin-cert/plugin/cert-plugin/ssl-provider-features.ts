import type { FinalizeRateLimitRetryOptions } from "@certd/acme-client";
import { NonRetryableException } from "@certd/lib-server";

/** 预验证：域名已在颁发机构侧完成验证，客户端不执行任何挑战 */
export const PRE_VALIDATED_CHALLENGE_TYPE = "pre-validated";
export const AWS_ACM_SSL_PROVIDER = "awsacm";

export const AWS_ACM_LINKS = {
  endpointDoc: "https://docs.aws.amazon.com/acm/latest/userguide/acm-acme-endpoints.html",
  eabDoc: "https://docs.aws.amazon.com/acm/latest/userguide/acm-acme-eab.html",
  domainValidationDoc: "https://docs.aws.amazon.com/acm/latest/userguide/acm-acme-domain-validation.html",
  troubleshootingDoc: "https://docs.aws.amazon.com/acm/latest/userguide/troubleshooting-acme.html",
  console: "https://console.aws.amazon.com/acm/home",
};

export type SslProviderFeature = {
  title: string;
  directoryUrlFromAccount: boolean;
  directoryUrlPattern: RegExp;
  directoryUrlFormat: string;
  preValidated: boolean;
  minOrderPollAttempts: number;
  finalizeRateLimitRetry?: FinalizeRateLimitRetryOptions;
  failureGuidance: string;
  csrRejectedGuidance: string;
};

/** 颁发机构行为特性表：按 sslProvider / caType 标识查找，不依赖系统设置存储（吊销路径也可用） */
const SSL_PROVIDER_FEATURES: Record<string, SslProviderFeature> = {
  [AWS_ACM_SSL_PROVIDER]: {
    title: "AWS ACM",
    directoryUrlFromAccount: true,
    directoryUrlPattern: /^https:\/\/acm-acme-enroll\.[a-z0-9]+(?:-[a-z0-9]+)*\.api\.aws\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\/directory$/,
    directoryUrlFormat: "https://acm-acme-enroll.<区域>.api.aws/<端点UUID>/directory",
    preValidated: true,
    // 9 次查询累计退避 5+10+20+30×5 = 185 秒，覆盖 AWS 至少 120 秒签发窗口
    minOrderPollAttempts: 9,
    // AWS FinalizeOrder 限速 0.2 次/秒
    finalizeRateLimitRetry: { maxRetries: 3, delayMs: 6000, jitterMs: 3000 },
    failureGuidance: [
      "请按以下步骤排查：",
      "1. 在 AWS ACM 控制台确认该域名的「ACME 域名验证」状态为 VALID，且验证范围（精确域名 / 子域名 / 泛域名）覆盖待申请的域名；",
      "2. 确认域名验证使用的 CNAME 记录仍然存在（删除后预验证会失效）；",
      "3. 如果签发仍在进行中，可调大「检查解析重试次数」后重新运行（AWS ACM 下该值低于 9 时按 9 处理）；",
      "4. 如果提交签发被颁发机构限流，请稍后重新运行，或错开多条 AWS ACM 流水线的运行时间；",
      "5. 如果提交签发被拒绝（例如 IAM 显式拒绝），确认「加密算法」被该 ACME 端点允许（可用算法以端点配置为准）。",
      `ACME 域名验证文档：${AWS_ACM_LINKS.domainValidationDoc}`,
      `ACME 排障文档：${AWS_ACM_LINKS.troubleshootingDoc}`,
      `ACM 控制台：${AWS_ACM_LINKS.console}`,
    ].join("\n"),
    csrRejectedGuidance: [
      "颁发机构拒绝了证书签名请求（CSR），与域名验证无关。请确认：",
      "1. 「加密算法」被该 ACME 端点允许（可用算法以端点配置为准）；",
      "2. 仍未解决时对照 ACME 排障文档排查。",
      `ACME 排障文档：${AWS_ACM_LINKS.troubleshootingDoc}`,
    ].join("\n"),
  },
};

export function getSslProviderFeature(sslProvider?: string | null): SslProviderFeature | undefined {
  if (!sslProvider || !Object.prototype.hasOwnProperty.call(SSL_PROVIDER_FEATURES, sslProvider)) {
    return undefined;
  }
  return SSL_PROVIDER_FEATURES[sslProvider];
}

export function getValidDirectoryUrl(feature: SslProviderFeature, directoryUrl?: string | null): string | undefined {
  const trimmed = String(directoryUrl || "").trim();
  if (!trimmed || !feature.directoryUrlPattern.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/** 只要任务或账号有一方带特性，双方颁发机构标识必须一致，否则在发起请求前直接不可重试失败 */
export function checkAccountMatchesSslProvider(sslProvider: string | undefined, accountCaType: string | undefined) {
  const feature = getSslProviderFeature(sslProvider) || getSslProviderFeature(accountCaType);
  if (!feature || sslProvider === accountCaType) {
    return;
  }
  throw new NonRetryableException(
    `ACME账号的颁发机构（${accountCaType || "未知"}）与证书颁发机构（${sslProvider || "未选择"}）不匹配，${feature.title} 的证书申请与 ${feature.title} 的 ACME 账号必须配套使用，请重新选择 ACME 账号`
  );
}

export function createAccountRequiredError(feature: SslProviderFeature) {
  return new NonRetryableException(`${feature.title} 需要通过 ACME 账号操作（申请与吊销证书都使用账号记录的端点地址），请为证书申请任务选择 ${feature.title} 的 ACME 账号`);
}
