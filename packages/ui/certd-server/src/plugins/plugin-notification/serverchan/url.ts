const DEFAULT_SERVERCHAN_ENDPOINT = "https://sctapi.ftqq.com";
const SERVERCHAN_MAX_KEY_REGEX = /^scx-([1-9][0-9]{0,19})-(.+)$/;
const SERVERCHAN_SC3_KEY_REGEX = /^sctp(\d+)t/;
const HTTP_URL_PREFIX_REGEX = /^https?:\/\//i;

/**
 * 按 SendKey 前缀解析 Server酱推送地址（规则与 serverchan-sdk 1.2.0 保持一致）：
 * - scx-<uid>-<token>（严格区分大小写，uid 为 1~20 位正整数） -> https://<uid>.max.ft07.com/<sendKey>.send
 * - sctp<uid>t...（严格区分大小写） -> https://<uid>.push.ft07.com/send/<sendKey>.send
 * - 其他（Turbo SCT... 等） -> <defaultEndpoint>/<sendKey>.send
 */
export function resolveServerChanSendUrl(sendKey: string, defaultEndpoint?: string): string {
  const key = (sendKey || "").trim();
  if (!key) {
    throw new Error("sendKey不能为空");
  }

  if (key.startsWith("scx-")) {
    const match = SERVERCHAN_MAX_KEY_REGEX.exec(key);
    if (!match) {
      throw new Error("Server酱 Max SendKey 格式无效，应为 scx-<uid>-<token>（uid 为正整数，且严格区分大小写）");
    }
    const uid = match[1];
    return `https://${uid}.max.ft07.com/${key}.send`;
  }

  if (key.startsWith("sctp")) {
    const match = SERVERCHAN_SC3_KEY_REGEX.exec(key);
    if (!match) {
      throw new Error("Server酱³ SendKey 格式无效，应以 sctp<uid>t 开头");
    }
    const uid = match[1];
    return `https://${uid}.push.ft07.com/send/${key}.send`;
  }

  const trimmedEndpoint = (defaultEndpoint || DEFAULT_SERVERCHAN_ENDPOINT).trim().replace(/\/+$/, "");
  const baseEndpoint = trimmedEndpoint || DEFAULT_SERVERCHAN_ENDPOINT;
  return `${baseEndpoint}/${key}.send`;
}

/**
 * 解析 Server酱³ / Max 插件的目标地址：
 * - 若填写完整 http(s):// ApiURL，则去除首尾空白后直接使用（兼容历史配置）
 * - 否则按 SendKey 规则自动路由
 */
export function resolveServerChan3TargetUrl(apiURLOrSendKey: string): string {
  const value = (apiURLOrSendKey || "").trim();
  if (!value) {
    throw new Error("ApiURL 或 sendKey 不能为空");
  }
  if (HTTP_URL_PREFIX_REGEX.test(value)) {
    return value;
  }
  return resolveServerChanSendUrl(value);
}
