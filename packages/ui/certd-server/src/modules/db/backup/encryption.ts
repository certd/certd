import fs from "node:fs";
import path from "node:path";
import type { ILogger } from "@certd/basic";
import { hashFile } from "./archive.js";
import { buildIsolatedEnv, isCommandNotFound, runProcess } from "./process-runner.js";
import { withTempDir } from "./temp.js";

export const BACKUP_ENCRYPTION_ITERATIONS = 200000;

export async function encryptBackupArchive(opts: {
  inputPath: string;
  outputPath: string;
  password: string;
  logger: ILogger;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ size: number; sha256: string }> {
  const { inputPath, outputPath, password, logger } = opts;
  if (!password) {
    throw new Error("备份加密密码不能为空");
  }
  if (password.includes("\n") || password.includes("\r")) {
    throw new Error("备份加密密码不能包含换行符");
  }
  await withTempDir("certd_backup_enc_", async credentialsDir => {
    const passwordFile = path.join(credentialsDir, "password.txt");
    await fs.promises.writeFile(passwordFile, password, { mode: 0o600 });
    await fs.promises.chmod(passwordFile, 0o600);
    const env = buildIsolatedEnv();
    try {
      await runProcess({
        cmd: "openssl",
        args: [
          "enc",
          "-aes-256-cbc",
          "-md",
          "sha256",
          "-salt",
          "-pbkdf2",
          "-iter",
          String(BACKUP_ENCRYPTION_ITERATIONS),
          "-in",
          inputPath,
          "-out",
          outputPath,
          "-pass",
          `file:${passwordFile}`,
        ],
        env,
        logger,
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
        secrets: [password],
      });
    } catch (e) {
      if (isCommandNotFound(e)) {
        throw new Error("未找到openssl命令，无法加密备份文件");
      }
      throw e;
    }
  });
  const stat = await fs.promises.stat(outputPath);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error("加密后的数据库备份文件为空");
  }
  await fs.promises.chmod(outputPath, 0o600);
  const hash = await hashFile(outputPath);
  return { size: stat.size, sha256: hash.sha256 };
}
