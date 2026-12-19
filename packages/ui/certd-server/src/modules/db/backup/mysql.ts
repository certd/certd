import type { DbBackupConfig, DbBackupDumpOptions } from "./config.js";
import { writeMysqlCredentialsFile } from "./credentials.js";
import { buildIsolatedEnv, isCommandNotFound, runProcess } from "./process-runner.js";
import { resolveSslConfig, type NormalizedSslConfig } from "./ssl.js";
import { withTempDir } from "./temp.js";

export type MysqlClientFlavor = "mysql" | "mariadb";

function getMysqlConnectionArgs(config: DbBackupConfig): string[] {
  const args: string[] = [];
  if (config.socketPath) {
    args.push(`--socket=${config.socketPath}`);
  } else {
    args.push("--protocol=TCP");
    if (config.host) {
      args.push(`--host=${config.host}`);
    }
    if (config.port) {
      args.push(`--port=${config.port}`);
    }
  }
  if (config.username) {
    args.push(`--user=${config.username}`);
  }
  return args;
}

export function buildMysqlDumpArgs(opts: {
  config: DbBackupConfig;
  outputPath: string;
  flavor: MysqlClientFlavor;
  ssl: NormalizedSslConfig;
  credentialsFile: string;
}): string[] {
  const { config, outputPath, flavor, ssl, credentialsFile } = opts;
  const args = [
    `--defaults-file=${credentialsFile}`,
    "--single-transaction",
    "--quick",
    "--skip-add-locks",
    "--no-tablespaces",
    "--default-character-set=utf8mb4",
    `--result-file=${outputPath}`,
  ];
  args.push(...getMysqlConnectionArgs(config));
  appendMysqlSslArgs(args, flavor, ssl);
  // Certd 业务表不依赖存储过程/事件；默认不导出 routines/events，避免备份账号需要额外权限
  args.push(config.database);
  return args;
}

function appendMysqlSslArgs(args: string[], flavor: MysqlClientFlavor, ssl: NormalizedSslConfig) {
  if (!ssl.enabled) {
    if (flavor === "mariadb") {
      args.push("--skip-ssl");
    } else {
      args.push("--ssl-mode=DISABLED");
    }
    return;
  }
  if (flavor === "mariadb") {
    args.push("--ssl");
    if (ssl.rejectUnauthorized) {
      args.push("--ssl-verify-server-cert");
    } else {
      args.push("--skip-ssl-verify-server-cert");
    }
  } else {
    if (!ssl.rejectUnauthorized) {
      args.push("--ssl-mode=REQUIRED");
    } else if (ssl.verifyIdentity) {
      args.push("--ssl-mode=VERIFY_IDENTITY");
    } else {
      args.push("--ssl-mode=VERIFY_CA");
    }
  }
  if (ssl.ca) {
    args.push(`--ssl-ca=${ssl.ca}`);
  }
  if (ssl.cert) {
    args.push(`--ssl-cert=${ssl.cert}`);
  }
  if (ssl.key) {
    args.push(`--ssl-key=${ssl.key}`);
  }
}

async function detectMysqlClientFlavor(cmd: string, credentialsFile: string, env: NodeJS.ProcessEnv, opts: DbBackupDumpOptions): Promise<MysqlClientFlavor> {
  const result = await runProcess({
    cmd,
    args: [`--defaults-file=${credentialsFile}`, "--version"],
    env,
    logger: opts.logger,
    captureStdout: true,
    timeoutMs: 30000,
    signal: opts.signal,
    secrets: opts.config.password ? [opts.config.password] : [],
  });
  const versionText = `${result.stdout}\n${result.stderr}`;
  if (/mariadb/i.test(versionText)) {
    return "mariadb";
  }
  return "mysql";
}

async function warnNonInnoDbTables(opts: DbBackupDumpOptions, credentialsFile: string, env: NodeJS.ProcessEnv) {
  const query =
    "SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' AND ENGINE IS NOT NULL AND ENGINE <> 'InnoDB'";
  const candidates = ["mysql", "mariadb"];
  for (const cmd of candidates) {
    const args = [`--defaults-file=${credentialsFile}`, "--batch", "--skip-column-names", "--default-character-set=utf8mb4", "-e", query];
    args.push(...getMysqlConnectionArgs(opts.config));
    args.push(`--database=${opts.config.database}`);
    try {
      const result = await runProcess({
        cmd,
        args,
        env,
        logger: opts.logger,
        captureStdout: true,
        timeoutMs: 30000,
        signal: opts.signal,
        secrets: opts.config.password ? [opts.config.password] : [],
      });
      const tables = result.stdout
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line.length > 0);
      if (tables.length > 0) {
        opts.logger.warn(`检测到非InnoDB表，单事务备份可能无法保证这些表的一致性：${tables.slice(0, 10).join(", ")}`);
      }
      return;
    } catch (e) {
      if (isCommandNotFound(e)) {
        continue;
      }
      opts.logger.warn("检查MySQL表引擎失败，继续执行备份");
      return;
    }
  }
}

export async function dumpMysql(opts: DbBackupDumpOptions) {
  const { config, outputPath, tempDir, logger } = opts;
  const candidates = config.type === "mariadb" ? ["mariadb-dump", "mysqldump"] : ["mysqldump", "mariadb-dump"];
  await withTempDir("certd_db_cred_", async credentialsDir => {
    const credentialsFile = await writeMysqlCredentialsFile(credentialsDir, config.password);
    const env = buildIsolatedEnv();
    for (const cmd of candidates) {
      let flavor: MysqlClientFlavor;
      try {
        flavor = await detectMysqlClientFlavor(cmd, credentialsFile, env, opts);
      } catch (e) {
        if (isCommandNotFound(e)) {
          continue;
        }
        throw e;
      }
      const ssl = await resolveSslConfig(config.ssl, tempDir);
      const args = buildMysqlDumpArgs({ config, outputPath, flavor, ssl, credentialsFile });
      await warnNonInnoDbTables(opts, credentialsFile, env);
      await runProcess({
        cmd,
        args,
        env,
        logger,
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
        secrets: config.password ? [config.password] : [],
      });
      return;
    }
    throw new Error(`未找到可用的 MySQL 备份命令（${candidates.join(" / ")}），请先安装 MySQL/MariaDB 客户端`);
  });
}
