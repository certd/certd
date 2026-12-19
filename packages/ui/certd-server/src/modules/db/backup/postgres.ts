import fs from "node:fs";
import path from "node:path";
import type { DbBackupConfig, DbBackupDumpOptions } from "./config.js";
import { writePgCredentialsFile } from "./credentials.js";
import { buildIsolatedEnv, isCommandNotFound, runProcess } from "./process-runner.js";
import { resolveSslConfig, type NormalizedSslConfig } from "./ssl.js";
import { withTempDir } from "./temp.js";

export async function resolvePgDumpExecutable(configuredPath?: string): Promise<string> {
  const customPath = String(configuredPath || "").trim();
  if (customPath) {
    try {
      await fs.promises.access(customPath, fs.constants.X_OK);
      return customPath;
    } catch (e) {
      throw new Error(`配置的pg_dump路径不存在或不可执行：${customPath}`);
    }
  }
  const searchRoot = "/usr/lib/postgresql";
  try {
    const entries = await fs.promises.readdir(searchRoot, { withFileTypes: true });
    const versions = entries
      .filter(entry => entry.isDirectory() && /^\d+$/.test(entry.name))
      .map(entry => entry.name)
      .sort((a, b) => Number(b) - Number(a));
    for (const version of versions) {
      const candidate = path.join(searchRoot, version, "bin", "pg_dump");
      try {
        await fs.promises.access(candidate, fs.constants.X_OK);
        return candidate;
      } catch (e) {
        // 继续尝试下一个版本
      }
    }
  } catch (e) {
    // 非 Debian 多版本目录结构时回退到 PATH 中的 pg_dump
  }
  return "pg_dump";
}

export function buildPgDumpArgs(opts: { config: DbBackupConfig; outputPath: string }): string[] {
  const { config, outputPath } = opts;
  const args = ["--no-password", "--format=plain", "--no-owner", "--no-privileges", `--file=${outputPath}`];
  if (config.host) {
    args.push(`--host=${config.host}`);
  }
  if (config.port) {
    args.push(`--port=${config.port}`);
  }
  if (config.username) {
    args.push(`--username=${config.username}`);
  }
  args.push(`--dbname=${config.database}`);
  return args;
}

export function buildPgDumpEnv(opts: {
  config: DbBackupConfig;
  ssl: NormalizedSslConfig;
  credentialsFile: string;
  baseEnv?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const { ssl, credentialsFile } = opts;
  const overrides: Record<string, string> = {
    PGPASSFILE: credentialsFile,
    PGCONNECT_TIMEOUT: "15",
  };
  if (!ssl.enabled) {
    overrides.PGSSLMODE = "disable";
  } else if (!ssl.rejectUnauthorized) {
    overrides.PGSSLMODE = "require";
  } else {
    overrides.PGSSLMODE = "verify-full";
  }
  if (ssl.enabled) {
    if (ssl.ca) {
      overrides.PGSSLROOTCERT = ssl.ca;
    }
    if (ssl.cert) {
      overrides.PGSSLCERT = ssl.cert;
    }
    if (ssl.key) {
      overrides.PGSSLKEY = ssl.key;
    }
  }
  return buildIsolatedEnv(overrides, opts.baseEnv);
}

export async function dumpPostgres(opts: DbBackupDumpOptions) {
  const { config, outputPath, tempDir, logger } = opts;
  const ssl = await resolveSslConfig(config.ssl, tempDir);
  await withTempDir("certd_db_cred_", async credentialsDir => {
    const credentialsFile = await writePgCredentialsFile(credentialsDir, config);
    const args = buildPgDumpArgs({ config, outputPath });
    const env = buildPgDumpEnv({ config, ssl, credentialsFile });
    const cmd = await resolvePgDumpExecutable(opts.pgDumpPath);
    try {
      await runProcess({
        cmd,
        args,
        env,
        logger,
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
        secrets: config.password ? [config.password] : [],
      });
    } catch (e) {
      if (isCommandNotFound(e)) {
        throw new Error("未找到 pg_dump 命令，请先安装 PostgreSQL 客户端后重试");
      }
      const message = String((e as Error)?.message || "");
      if (/server version:[\s\S]*pg_dump version:|server version .*newer than pg_dump/i.test(message)) {
        throw new Error("PostgreSQL服务器版本高于当前pg_dump客户端版本，请安装匹配版本的PostgreSQL客户端（例如postgresql-client-18）");
      }
      throw e;
    }
  });
}
