import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const PRERESTORE_PASSWORD_FILENAME = ".db-backup-prerestore-password";

export function resolvePrerestorePasswordFilePath(dataDir = path.resolve("data")) {
  return path.join(dataDir, PRERESTORE_PASSWORD_FILENAME);
}

/**
 * 获取恢复前自动备份使用的随机密码：
 * - 密码保存在数据目录内部文件（0600权限），容器/服务重启后继续使用；
 * - 文件已存在且非空时直接复用旧密码，确保历史自动备份仍可解密。
 */
export async function getPrerestoreBackupPassword(dataDir = path.resolve("data")) {
  const filePath = resolvePrerestorePasswordFilePath(dataDir);
  let existing = "";
  let fileExists = false;
  try {
    existing = (await fs.promises.readFile(filePath, "utf8")).trim();
    fileExists = true;
  } catch (e: any) {
    if (e?.code !== "ENOENT") {
      throw e;
    }
  }
  if (existing) {
    return existing;
  }
  await fs.promises.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const password = crypto.randomBytes(24).toString("base64url");
  if (fileExists) {
    await fs.promises.writeFile(filePath, password, { encoding: "utf8", mode: 0o600 });
    await fs.promises.chmod(filePath, 0o600);
    return password;
  }
  try {
    await fs.promises.writeFile(filePath, password, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await fs.promises.chmod(filePath, 0o600);
    return password;
  } catch (e: any) {
    if (e?.code === "EEXIST") {
      const latest = (await fs.promises.readFile(filePath, "utf8")).trim();
      if (latest) {
        return latest;
      }
    }
    throw e;
  }
}

export async function readPrerestoreBackupPassword(dataDir = path.resolve("data")) {
  const filePath = resolvePrerestorePasswordFilePath(dataDir);
  try {
    const password = (await fs.promises.readFile(filePath, "utf8")).trim();
    return password || null;
  } catch (e: any) {
    if (e?.code === "ENOENT") {
      return null;
    }
    throw e;
  }
}
