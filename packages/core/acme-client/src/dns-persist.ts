// @ts-ignore
import psl from "psl";

export function getDnsPersistIssuer(directoryUrl?: string) {
  if (!directoryUrl) {
    return "letsencrypt.org";
  }

  let directory: URL;
  try {
    directory = new URL(directoryUrl);
  } catch {
    throw new Error(`ACME Directory URL无效，无法生成DNS持久验证Issuer：${directoryUrl}`);
  }

  const issuer = psl.get(directory.hostname);
  if (!issuer) {
    throw new Error(`无法从ACME Directory URL获取可注册主域名：${directory.hostname}`);
  }
  return issuer;
}

/**
 * 可用于验证指定域名的持久记录所在域名：从域名自身逐级向上，直到可注册主域名（apex）。
 * 泛域名按 RFC 8555 去掉 *. 前缀；无法识别可注册主域名时仅返回域名自身。
 */
export function getDnsPersistCandidateDomains(domain: string): string[] {
  const baseDomain = domain.replace(/^\*\./, "");
  const apexDomain = psl.get(baseDomain);
  const candidates = [baseDomain];
  if (!apexDomain) {
    return candidates;
  }

  let current = baseDomain;
  while (current !== apexDomain && current.endsWith(`.${apexDomain}`)) {
    current = current.substring(current.indexOf(".") + 1);
    candidates.push(current);
  }
  return candidates;
}

export type DnsPersistRecord = {
  issuerDomainName: string;
  accountUri: string;
  /** 带 policy=wildcard，可用于泛域名及子域名 */
  coversSubdomains: boolean;
  /** UNIX时间戳（秒） */
  persistUntil?: number;
};

export type DnsPersistMatchResult = { matched: true; coversSubdomains: boolean } | { matched: false; reason: string };

// RFC 8659 第4.2节 issue-value 语法
const PARAMETER_TAG = /^[a-z0-9]+(-+[a-z0-9]+)*$/i;
const PARAMETER_VALUE = /^[\x21-\x3a\x3c-\x7e]*$/;

function trimWhitespace(text: string) {
  return text.replace(/^[ \t]+|[ \t]+$/g, "");
}

function parseIssuerDomainName(recordText: string) {
  return trimWhitespace(recordText.split(";")[0]);
}

/**
 * 按 draft-ietf-acme-dns-persist-01 第4.1节解析持久验证记录，格式不符合规范时抛出异常
 */
export function parseDnsPersistRecord(recordText: string): DnsPersistRecord {
  const parameters = new Map<string, string>();
  for (const parameterText of recordText.split(";").slice(1)) {
    const separatorIndex = parameterText.indexOf("=");
    const tag = trimWhitespace(parameterText.substring(0, separatorIndex)).toLowerCase();
    const value = trimWhitespace(parameterText.substring(separatorIndex + 1));
    if (separatorIndex < 0 || !PARAMETER_TAG.test(tag) || !PARAMETER_VALUE.test(value)) {
      throw new Error(`参数格式错误:"${parameterText}"`);
    }
    if (parameters.has(tag)) {
      throw new Error(`重复参数:${tag}`);
    }
    parameters.set(tag, value);
  }

  const accountUri = parameters.get("accounturi");
  if (!accountUri) {
    throw new Error("缺少accounturi");
  }
  const record: DnsPersistRecord = {
    issuerDomainName: parseIssuerDomainName(recordText),
    accountUri,
    // wildcard 以外的 policy 值等同于没有 policy
    coversSubdomains: parameters.get("policy")?.toLowerCase() === "wildcard",
  };
  const persistUntil = parameters.get("persistuntil");
  if (persistUntil != null) {
    if (!/^\d+$/.test(persistUntil)) {
      throw new Error(`persistUntil格式错误，应为UNIX时间戳（秒）:${persistUntil}`);
    }
    record.persistUntil = Number(persistUntil);
  }
  return record;
}

/**
 * 判断一条TXT记录是否授权指定账号，规则与CA一致：按语义比较，不要求与Certd生成的值逐字相同
 */
export function matchDnsPersistRecord(recordText: string, req: { issuerDomainNames: string[]; accountUri: string; now?: number }): DnsPersistMatchResult {
  // 签发方须为小写且不带尾部点的规范形式，GTS 实测按原文精确比较，不做归一化
  const issuerDomainName = parseIssuerDomainName(recordText);
  if (!req.issuerDomainNames.includes(issuerDomainName)) {
    return { matched: false, reason: `签发方不匹配，期望:${req.issuerDomainNames.join("或")}，实际:${issuerDomainName}` };
  }

  let record: DnsPersistRecord;
  try {
    record = parseDnsPersistRecord(recordText);
  } catch (e: any) {
    return { matched: false, reason: e.message };
  }
  if (record.accountUri !== req.accountUri) {
    return { matched: false, reason: `accounturi不匹配，期望:${req.accountUri}，实际:${record.accountUri}` };
  }
  const now = req.now ?? Math.floor(Date.now() / 1000);
  if (record.persistUntil != null && now > record.persistUntil) {
    return { matched: false, reason: `记录已过期，persistUntil=${record.persistUntil}` };
  }
  return { matched: true, coversSubdomains: record.coversSubdomains };
}
