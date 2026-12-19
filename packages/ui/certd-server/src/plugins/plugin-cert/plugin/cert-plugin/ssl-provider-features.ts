import type { FinalizeRateLimitRetryOptions } from "@certd/acme-client";
import { NonRetryableException } from "@certd/lib-server";

/**
 * 颁发机构特性表：按颁发机构标识（任务的 sslProvider 或 ACME 账号的 caType）查找行为约束。
 *
 * 这些是行为约束而不是可配置项，所以不放进系统设置（系统设置中的颁发机构列表会被整体保存和替换，
 * 升级后旧数据不带新字段就会失效）。只按标识查找、不读系统设置，吊销路径手里只有账号的 caType 也能用。
 * 前端 mergeScript 是发往浏览器的字符串，拿不到这张表，其中直接写颁发机构标识。
 */

/** 预验证：域名已在颁发机构侧（ACME 协议之外）完成验证，客户端不执行任何挑战 */
export const PRE_VALIDATED_CHALLENGE_TYPE = "pre-validated";

export const AWS_ACM_SSL_PROVIDER = "awsacm";

export const AWS_ACM_LINKS = {
  endpointDoc: "https://docs.aws.amazon.com/acm/latest/userguide/acm-acme-endpoints.html",
  eabDoc: "https://docs.aws.amazon.com/acm/latest/userguide/acm-acme-eab.html",
  domainValidationDoc: "https://docs.aws.amazon.com/acm/latest/userguide/acm-acme-domain-validation.html",
  troubleshootingDoc: "https://docs.aws.amazon.com/acm/latest/userguide/troubleshooting-acme.html",
  // 未找到 ACME 端点页的稳定深链，不自行拼接
  console: "https://console.aws.amazon.com/acm/home",
};

export type SslProviderFeature = {
  /** 用于错误信息的颁发机构名称 */
  title: string;
  /** Directory URL 由用户填写在 ACME 账号上，没有内置端点 */
  directoryUrlFromAccount: boolean;
  /** Directory URL 白名单格式 */
  directoryUrlPattern: RegExp;
  /** 错误信息中展示的地址格式 */
  directoryUrlFormat: string;
  /** 固定使用预验证 */
  preValidated: boolean;
  /** 允许的私钥算法 */
  allowedPrivateKeyTypes: string[];
  /** 订单轮询（退避）最少次数 */
  minOrderPollAttempts: number;
  /** 提交签发被限流时的重试参数 */
  finalizeRateLimitRetry?: FinalizeRateLimitRetryOptions;
  /** 预验证申请失败时追加的固定引导 */
  failureGuidance: string;
  /** 颁发机构拒绝 CSR（ACME 问题类型 badCSR）时改用的引导，与域名验证无关 */
  csrRejectedGuidance: string;
};

const AWS_ACM_FAILURE_GUIDANCE = [
  "请按以下步骤排查：",
  "1. 在 AWS ACM 控制台确认该域名的「ACME 域名验证」状态为 VALID，且验证范围（精确域名 / 子域名 / 泛域名）覆盖待申请的域名；",
  "2. 确认域名验证使用的 CNAME 记录仍然存在（删除后预验证会失效）；",
  "3. 如果签发仍在进行中，可调大「检查解析重试次数」后重新运行（AWS ACM 下该值低于 9 时按 9 处理）；",
  "4. 如果提交签发被颁发机构限流，请稍后重新运行，或错开多条 AWS ACM 流水线的运行时间。",
  `ACME 域名验证文档：${AWS_ACM_LINKS.domainValidationDoc}`,
  `ACME 排障文档：${AWS_ACM_LINKS.troubleshootingDoc}`,
  `ACM 控制台：${AWS_ACM_LINKS.console}`,
].join("\n");

const AWS_ACM_CSR_REJECTED_GUIDANCE = [
  "颁发机构拒绝了证书签名请求（CSR），与域名验证无关。请确认：",
  "1. 「加密算法」为 RSA 2048 或 EC 384，且该 ACME 端点允许这种算法；",
  "2. 仍未解决时对照 ACME 排障文档排查。",
  `ACME 排障文档：${AWS_ACM_LINKS.troubleshootingDoc}`,
].join("\n");

const SSL_PROVIDER_FEATURES: Record<string, SslProviderFeature> = {
  [AWS_ACM_SSL_PROVIDER]: {
    title: "AWS ACM",
    directoryUrlFromAccount: true,
    directoryUrlPattern: /^https:\/\/acm-acme-enroll\.[a-z0-9]+(?:-[a-z0-9]+)*\.api\.aws\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\/directory$/,
    directoryUrlFormat: "https://acm-acme-enroll.<区域>.api.aws/<端点UUID>/directory",
    preValidated: true,
    allowedPrivateKeyTypes: ["rsa_2048", "ec_384"],
    // 9 次查询之间退避 5+10+20+30×5 秒，累计 185 秒，覆盖 AWS 要求的至少 120 秒签发等待
    minOrderPollAttempts: 9,
    // AWS 对 FinalizeOrder 限速每 5 秒 1 次
    finalizeRateLimitRetry: { maxRetries: 3, delayMs: 6000, jitterMs: 3000 },
    failureGuidance: AWS_ACM_FAILURE_GUIDANCE,
    csrRejectedGuidance: AWS_ACM_CSR_REJECTED_GUIDANCE,
  },
};

/**
 * 按颁发机构标识取特性；不带特性的颁发机构（内置、自定义ACME、本地CA）返回 undefined
 */
export function getSslProviderFeature(sslProvider?: string | null): SslProviderFeature | undefined {
  if (!sslProvider) {
    return undefined;
  }
  if (!Object.prototype.hasOwnProperty.call(SSL_PROVIDER_FEATURES, sslProvider)) {
    return undefined;
  }
  return SSL_PROVIDER_FEATURES[sslProvider];
}

/**
 * 校验颁发机构特性要求的 Directory URL：去掉首尾空白后符合白名单格式时返回去空白后的地址，否则返回 undefined
 */
export function getValidDirectoryUrl(feature: SslProviderFeature, directoryUrl?: string | null): string | undefined {
  const trimmed = String(directoryUrl || "").trim();
  if (!trimmed) {
    return undefined;
  }
  if (!feature.directoryUrlPattern.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/**
 * 检查任务（或 AcmeService）的颁发机构与 ACME 账号记录的颁发机构是否配对：
 * 只要有一方带特性，双方必须相同；不一致时带着错误的端点去下单或吊销没有意义，抛出不可重试异常。
 */
export function checkAccountMatchesSslProvider(sslProvider: string | undefined, accountCaType: string | undefined) {
  const providerFeature = getSslProviderFeature(sslProvider);
  const accountFeature = getSslProviderFeature(accountCaType);
  if (!providerFeature && !accountFeature) {
    return;
  }
  if (sslProvider === accountCaType) {
    return;
  }
  const featureTitle = (providerFeature || accountFeature).title;
  throw new NonRetryableException(
    `ACME账号的颁发机构（${accountCaType || "未知"}）与证书颁发机构（${sslProvider || "未选择"}）不匹配，${featureTitle} 的证书申请与 ${featureTitle} 的 ACME 账号必须配套使用，请重新选择 ACME 账号`
  );
}

/**
 * 端点地址来自账号的颁发机构在没有账号时的统一错误（旧版步骤取目录地址、不带账号吊销）
 */
export function createAccountRequiredError(feature: SslProviderFeature) {
  return new NonRetryableException(`${feature.title} 需要通过 ACME 账号操作（申请与吊销证书都使用账号记录的端点地址），请为证书申请任务选择 ${feature.title} 的 ACME 账号`);
}
