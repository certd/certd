import type { DbBackupConfig, DbBackupDumpOptions } from "./config.js";
import { writePgCredentialsFile } from "./credentials.js";
import { buildIsolatedEnv, isCommandNotFound, runProcess } from "./process-runner.js";
import { resolveSslConfig, type NormalizedSslConfig } from "./ssl.js";
import { withTempDir } from "./temp.js";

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
    try {
      await runProcess({
        cmd: "pg_dump",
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
      throw e;
    }
  });
}
