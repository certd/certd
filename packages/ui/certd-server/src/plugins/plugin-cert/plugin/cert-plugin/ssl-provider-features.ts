import { NonRetryableException } from "@certd/lib-server";

export const AWS_ACM_SSL_PROVIDER = "awsacm";

export const AWS_ACM_LINKS = {
  endpointDoc: "https://docs.aws.amazon.com/acm/latest/userguide/acm-acme-endpoints.html",
  eabDoc: "https://docs.aws.amazon.com/acm/latest/userguide/acm-acme-eab.html",
  domainValidationDoc: "https://docs.aws.amazon.com/acm/latest/userguide/acm-acme-domain-validation.html",
};

export type SslProviderFeature = {
  title: string;
  directoryUrlFromAccount: boolean;
  directoryUrlPattern: RegExp;
  directoryUrlFormat: string;
  preValidated: boolean;
  minOrderPollAttempts: number;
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
