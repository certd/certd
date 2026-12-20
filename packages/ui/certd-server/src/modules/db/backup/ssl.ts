import fs from "node:fs";
import path from "node:path";

export type NormalizedSslConfig = {
  enabled: boolean;
  rejectUnauthorized: boolean;
  verifyIdentity: boolean;
  ca?: string;
  cert?: string;
  key?: string;
};

function isFalseValue(value: unknown) {
  return value === false || value === "false";
}

function isTrueValue(value: unknown) {
  return value === true || value === "true";
}

export async function resolveSslConfig(rawSsl: unknown, tempDir: string): Promise<NormalizedSslConfig> {
  if (rawSsl === undefined || rawSsl === null || rawSsl === "" || isFalseValue(rawSsl)) {
    return { enabled: false, rejectUnauthorized: false, verifyIdentity: false };
  }
  if (rawSsl === "no-verify") {
    return { enabled: true, rejectUnauthorized: false, verifyIdentity: false };
  }
  if (isTrueValue(rawSsl)) {
    return { enabled: true, rejectUnauthorized: true, verifyIdentity: true };
  }
  if (typeof rawSsl !== "object") {
    return { enabled: true, rejectUnauthorized: true, verifyIdentity: true };
  }

  const sslObject = rawSsl as Record<string, any>;
  const rejectUnauthorized = !isFalseValue(sslObject.rejectUnauthorized);
  // 默认校验服务器主机名（MySQL使用VERIFY_IDENTITY），仅显式 verifyIdentity=false 时降级为仅校验CA
  const verifyIdentity = !isFalseValue(sslObject.verifyIdentity);
  const ca = await materializeSslFile(sslObject.ca, tempDir, "ssl-ca.pem", false);
  const cert = await materializeSslFile(sslObject.cert, tempDir, "ssl-cert.pem", false);
  const key = await materializeSslFile(sslObject.key, tempDir, "ssl-key.pem", true);
  return {
    enabled: true,
    rejectUnauthorized,
    verifyIdentity,
    ca,
    cert,
    key,
  };
}

async function materializeSslFile(value: unknown, tempDir: string, filename: string, privateKey: boolean): Promise<string | undefined> {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  let text: string;
  if (Array.isArray(value)) {
    text = value.map(item => String(item)).join("\n");
  } else if (Buffer.isBuffer(value)) {
    text = value.toString("utf8");
  } else {
    text = String(value);
  }
  if (text.trim() === "") {
    return undefined;
  }
  if (text.includes("-----BEGIN")) {
    const filePath = path.join(tempDir, filename);
    await fs.promises.writeFile(filePath, text, { mode: 0o600 });
    await fs.promises.chmod(filePath, 0o600);
    return filePath;
  }
  let realPath: string;
  try {
    realPath = await fs.promises.realpath(text);
  } catch (e) {
    throw new Error(`数据库SSL配置文件不存在：${text}`);
  }
  const stat = await fs.promises.stat(realPath);
  if (!stat.isFile()) {
    throw new Error(`数据库SSL配置不是普通文件：${text}`);
  }
  try {
    await fs.promises.access(realPath, fs.constants.R_OK);
  } catch (e) {
    throw new Error(`数据库SSL配置文件不可读：${text}`);
  }
  if (privateKey && process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new Error(`数据库SSL私钥文件权限过宽，请设置为仅当前用户可读（例如0600）：${text}`);
  }
  return realPath;
}
