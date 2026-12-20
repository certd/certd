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
  if (flavor === "mysql") {
    // 不输出SET @@GLOBAL.GTID_PURGED/SET SQL_LOG_BIN=0：避免恢复到普通备份账号或不同GTID状态服务器时失败
    args.push("--set-gtid-purged=OFF");
  }
  // Certd 业务表不依赖存储过程/事件；默认不导出 routines/events，避免备份账号需要额外权限
  args.push(config.database);
  return args;
}

export function appendMysqlSslArgs(args: string[], flavor: MysqlClientFlavor, ssl: NormalizedSslConfig) {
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

export async function detectMysqlClientFlavor(
  cmd: string,
  credentialsFile: string,
  env: NodeJS.ProcessEnv,
  opts: { config: DbBackupConfig; logger: DbBackupDumpOptions["logger"]; signal?: AbortSignal }
): Promise<MysqlClientFlavor> {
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

export function buildMysqlRestoreArgs(opts: {
  config: DbBackupConfig;
  credentialsFile: string;
  flavor: MysqlClientFlavor;
  ssl: NormalizedSslConfig;
}): string[] {
  const args = [`--defaults-file=${opts.credentialsFile}`, "--default-character-set=utf8mb4"];
  args.push(...getMysqlConnectionArgs(opts.config));
  appendMysqlSslArgs(args, opts.flavor, opts.ssl);
  args.push(opts.config.database);
  return args;
}

export function buildMysqlEngineCheckArgs(opts: {
  config: DbBackupConfig;
  credentialsFile: string;
  flavor: MysqlClientFlavor;
  ssl: NormalizedSslConfig;
  query: string;
}): string[] {
  const args = [
    `--defaults-file=${opts.credentialsFile}`,
    "--batch",
    "--skip-column-names",
    "--default-character-set=utf8mb4",
    "-e",
    opts.query,
  ];
  args.push(...getMysqlConnectionArgs(opts.config));
  appendMysqlSslArgs(args, opts.flavor, opts.ssl);
  args.push(`--database=${opts.config.database}`);
  return args;
}

function getMysqlEngineCheckErrorType(error: unknown): "tls" | "auth" | "permission" | "other" {
  const message = String((error as Error)?.message || error || "");
  if (/(ssl|tls|certificate|cert\b|handshake|cipher|verify)/i.test(message)) {
    return "tls";
  }
  if (/(ERROR 1045|Access denied for user)/i.test(message)) {
    return "auth";
  }
  if (/(ERROR 1142|ERROR 1044|command denied|PROCESS privilege|permission denied)/i.test(message)) {
    return "permission";
  }
  return "other";
}

async function warnNonInnoDbTables(
  opts: DbBackupDumpOptions,
  credentialsFile: string,
  env: NodeJS.ProcessEnv,
  flavor: MysqlClientFlavor,
  ssl: NormalizedSslConfig
) {
  const query =
    "SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' AND ENGINE IS NOT NULL AND ENGINE <> 'InnoDB'";
  const candidates = ["mysql", "mariadb"];
  for (const cmd of candidates) {
    const args = buildMysqlEngineCheckArgs({
      config: opts.config,
      credentialsFile,
      flavor,
      ssl,
      query,
    });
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
        const tableList = tables.slice(0, 10).join(", ");
        const message = `检测到非InnoDB表，--single-transaction无法保证这些表的一致性：${tableList}`;
        if (!opts.allowMysqlEngineCheckFailure) {
          throw new Error(`${message}；如确认可接受一致性风险，请显式开启“允许跳过MySQL一致性检查”`);
        }
        opts.logger.warn(`${message}；已按配置显式允许跳过一致性检查继续备份`);
      }
      return;
    } catch (e) {
      if (isCommandNotFound(e)) {
        continue;
      }
      const errorType = getMysqlEngineCheckErrorType(e);
      const detail = (e as Error).message;
      if (errorType === "tls") {
        throw new Error(`检查MySQL表引擎时TLS/SSL连接失败，已终止备份：${detail}`);
      }
      if (errorType === "auth") {
        throw new Error(`检查MySQL表引擎时认证失败，已终止备份：${detail}`);
      }
      if (errorType === "permission") {
        if (!opts.allowMysqlEngineCheckFailure) {
          throw new Error(`检查MySQL表引擎权限不足，无法确认是否全部为InnoDB，已终止备份：${detail}；请补充权限或显式开启“允许跳过MySQL一致性检查”`);
        }
        opts.logger.warn(`检查MySQL表引擎权限不足，已按配置显式允许跳过一致性检查继续备份：${detail}`);
        return;
      }
      if (!opts.allowMysqlEngineCheckFailure) {
        throw new Error(`检查MySQL表引擎失败，无法确认备份一致性，已终止备份：${detail}`);
      }
      opts.logger.warn(`检查MySQL表引擎失败，已按配置显式允许跳过一致性检查继续备份：${detail}`);
      return;
    }
  }
  if (!opts.allowMysqlEngineCheckFailure) {
    throw new Error("无法完成MySQL表引擎一致性检查：未找到 mysql/mariadb 客户端；请安装客户端或显式开启“允许跳过MySQL一致性检查”");
  }
  opts.logger.warn("未找到 mysql/mariadb 客户端，已按配置显式允许跳过一致性检查继续备份");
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
      await warnNonInnoDbTables(opts, credentialsFile, env, flavor, ssl);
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
