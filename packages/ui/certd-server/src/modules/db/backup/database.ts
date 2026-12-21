import fs from "node:fs";
import crypto from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import type { ILogger } from "@certd/basic";
import {
  buildIsolatedEnv,
  isCommandNotFound,
  resolveSslConfig,
  runProcess,
  withTempDir,
  writeMysqlCredentialsFile,
  writePgCredentialsFile,
  type DbBackupConfig,
  type DbBackupDumpOptions,
  type DbBackupType,
  type NormalizedSslConfig,
} from "./common.js";

export async function createDatabaseDump(opts: DbBackupDumpOptions): Promise<void> {
  const { config } = opts;
  try {
    if (config.type === "sqlite") {
      await dumpSqlite(opts);
    } else if (config.type === "mysql" || config.type === "mariadb") {
      await dumpMysql(opts);
    } else if (config.type === "postgres") {
      await dumpPostgres(opts);
    } else {
      throw new Error(`当前数据库类型不支持自动备份：${(config as any).type}`);
    }
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(opts.outputPath);
    } catch (e) {
      throw new Error(`${config.type} 数据库备份未生成备份文件`);
    }
    if (!stat.isFile() || stat.size === 0) {
      throw new Error(`${config.type} 数据库备份文件为空`);
    }
  } catch (e) {
    await fs.promises.rm(opts.outputPath, { force: true }).catch(() => undefined);
    throw e;
  }
}

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii");

async function assertSqliteBackupFile(filePath: string) {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const header = Buffer.alloc(SQLITE_MAGIC.length);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead !== header.length || !header.equals(SQLITE_MAGIC)) {
      throw new Error("SQLite备份文件无效：生成的文件不是有效的SQLite数据库");
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
}

type BetterSqliteRow = Record<string, unknown>;
type BetterSqliteStatement = { get(): BetterSqliteRow };
type BetterSqliteDatabase = {
  backup(destination: string): Promise<unknown>;
  prepare(sql: string): BetterSqliteStatement;
  close(): void;
};

type BetterSqliteConstructor = new (filename: string, options?: Record<string, unknown>) => BetterSqliteDatabase;

function isSqliteNativeUnavailable(error: unknown) {
  const err = error as { code?: string; message?: string };
  const message = String(err?.message || error || "");
  if (err?.code === "ERR_DLOPEN_FAILED" || err?.code === "MODULE_NOT_FOUND") {
    return true;
  }
  return (
    message.includes("Could not locate the bindings file") ||
    message.includes("was compiled against a different Node.js version") ||
    message.includes("Cannot find module 'better-sqlite3'") ||
    message.includes("Cannot find package 'better-sqlite3'")
  );
}

async function tryDumpWithBetterSqlite3(opts: DbBackupDumpOptions): Promise<boolean> {
  let DatabaseCtor: BetterSqliteConstructor | undefined;
  try {
    const module = (await import("better-sqlite3")) as unknown as { default?: BetterSqliteConstructor };
    DatabaseCtor = module.default;
  } catch (e) {
    if (!isSqliteNativeUnavailable(e)) {
      throw e;
    }
    opts.logger.warn("better-sqlite3不可用，尝试使用sqlite3命令行执行一致性备份");
    return false;
  }
  if (!DatabaseCtor) {
    return false;
  }
  let db: BetterSqliteDatabase;
  try {
    db = new DatabaseCtor(opts.config.database, {
      readonly: true,
      fileMustExist: true,
      timeout: 5000,
    });
  } catch (e) {
    if (!isSqliteNativeUnavailable(e)) {
      throw e;
    }
    opts.logger.warn("better-sqlite3初始化失败，尝试使用sqlite3命令行执行一致性备份");
    return false;
  }
  try {
    await db.backup(opts.outputPath);
  } finally {
    try {
      db.close();
    } catch (e) {
      opts.logger.warn(`关闭SQLite备份连接失败：${(e as Error).message}`);
    }
  }
  await fs.promises.chmod(opts.outputPath, 0o600);
  await assertSqliteBackupFile(opts.outputPath);
  return true;
}

async function dumpWithSqlite3Cli(opts: DbBackupDumpOptions) {
  const escapedOutputPath = opts.outputPath.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"");
  const env = buildIsolatedEnv();
  let result;
  try {
    result = await runProcess({
      cmd: "sqlite3",
      args: [opts.config.database, `.backup "${escapedOutputPath}"`],
      env,
      logger: opts.logger,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    });
  } catch (e) {
    if (isCommandNotFound(e)) {
      throw new Error("SQLite一致性备份不可用：better-sqlite3加载失败且未找到sqlite3命令");
    }
    throw e;
  }
  const stderr = String(result?.stderr || "").trim();
  if (stderr) {
    throw new Error(`SQLite一致性备份失败：${stderr}`);
  }
  await fs.promises.chmod(opts.outputPath, 0o600);
  await assertSqliteBackupFile(opts.outputPath);
}

export async function dumpSqlite(opts: DbBackupDumpOptions) {
  const dbPath = opts.config.database;
  if (!dbPath || dbPath === ":memory:") {
    throw new Error("SQLite数据库路径未配置或为内存数据库，无法备份");
  }
  if (!fs.existsSync(dbPath)) {
    throw new Error(`SQLite数据库文件不存在：${dbPath}`);
  }
  const dumped = await tryDumpWithBetterSqlite3(opts);
  if (!dumped) {
    await dumpWithSqlite3Cli(opts);
  }
}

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

export async function resolvePgDumpExecutable(configuredPath?: string): Promise<string> {
  const customPath = String(configuredPath || "").trim();
  if (customPath) {
    if (!path.isAbsolute(customPath)) {
      throw new Error(`配置的pg_dump路径必须为绝对路径：${customPath}`);
    }
    let realPath: string;
    try {
      realPath = await fs.promises.realpath(customPath);
    } catch (e) {
      throw new Error(`配置的pg_dump路径不存在或不可执行：${customPath}`);
    }
    const stat = await fs.promises.lstat(realPath);
    if (!stat.isFile()) {
      throw new Error(`配置的pg_dump路径不是普通文件：${customPath}`);
    }
    try {
      await fs.promises.access(realPath, fs.constants.X_OK);
    } catch (e) {
      throw new Error(`配置的pg_dump路径不存在或不可执行：${customPath}`);
    }
    if (process.platform !== "win32") {
      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      if (uid !== undefined && stat.uid !== 0 && stat.uid !== uid) {
        throw new Error(`配置的pg_dump文件所有者不可信：${customPath}`);
      }
      if ((stat.mode & 0o022) !== 0) {
        throw new Error(`配置的pg_dump文件权限过宽（禁止组/其他用户写入）：${customPath}`);
      }
    }
    return realPath;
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

export async function detectPgDumpAvailable(): Promise<boolean> {
  try {
    const cmd = await resolvePgDumpExecutable();
    await runProcess({
      cmd,
      args: ["--version"],
      env: buildIsolatedEnv(),
      logger: { info() {}, warn() {}, error() {} } as any,
      captureStdout: true,
      timeoutMs: 5000,
    });
    return true;
  } catch (e) {
    return false;
  }
}

export async function resolvePsqlExecutable(pgDumpPath?: string) {
  try {
    const pgDump = await resolvePgDumpExecutable(pgDumpPath);
    if (path.isAbsolute(pgDump)) {
      const psqlPath = path.join(path.dirname(pgDump), "psql");
      try {
        await fs.promises.access(psqlPath, fs.constants.X_OK);
        return psqlPath;
      } catch (e) {
        // 回退到 PATH 中的 psql
      }
    }
  } catch (e) {
    // pg_dump 路径配置无效时仍尝试 PATH 中的 psql
  }
  return "psql";
}

export function buildPgRestoreArgs(opts: { config: DbBackupConfig; dumpPath: string }): string[] {
  const { config, dumpPath } = opts;
  const args = ["--no-password", "-v", "ON_ERROR_STOP=1", "--single-transaction"];
  if (config.host) {
    args.push(`--host=${config.host}`);
  }
  if (config.port) {
    args.push(`--port=${config.port}`);
  }
  if (config.username) {
    args.push(`--username=${config.username}`);
  }
  args.push(`--dbname=${config.database}`, `--file=${dumpPath}`);
  return args;
}

export function buildPgDumpArgs(opts: { config: DbBackupConfig; outputPath: string }): string[] {
  const { config, outputPath } = opts;
  const args = ["--no-password", "--format=plain", "--clean", "--if-exists", "--no-owner", "--no-privileges", `--file=${outputPath}`];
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

async function readPgDumpServerMajor(outputPath: string) {
  const handle = await fs.promises.open(outputPath, "r");
  try {
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, bytesRead).toString("utf8");
    const match = head.match(/^-- Dumped from database version (\d+)/m);
    return match ? Number(match[1]) : 0;
  } finally {
    await handle.close();
  }
}

/**
 * pg_dump 17/18 会无条件输出 SET transaction_timeout = 0，但 PostgreSQL 14-16 不识别该参数，
 * 导致导出的SQL无法恢复到旧版本服务器。按dump头部的服务器版本在需要时以流式方式移除该行。
 */
export async function rewritePgDumpForRestore(outputPath: string, tempDir: string) {
  const serverMajor = await readPgDumpServerMajor(outputPath);
  if (!(serverMajor > 0 && serverMajor < 17)) {
    return false;
  }
  const tmpPath = path.join(tempDir, `.pg_dump_sanitize_${process.pid}_${crypto.randomBytes(4).toString("hex")}.sql`);
  const source = fs.createReadStream(outputPath, { encoding: "utf8" });
  const target = fs.createWriteStream(tmpPath, { mode: 0o600 });
  let pending = "";
  let removed = false;
  const shouldSkipLine = (line: string) => {
    if (removed) {
      return false;
    }
    if (line === "SET transaction_timeout = 0;\n" || line === "SET transaction_timeout = 0;\r\n") {
      removed = true;
      return true;
    }
    return false;
  };
  try {
    for await (const chunk of source) {
      pending += chunk;
      let lineEnd = pending.indexOf("\n");
      while (lineEnd >= 0) {
        const line = pending.slice(0, lineEnd + 1);
        pending = pending.slice(lineEnd + 1);
        if (!shouldSkipLine(line)) {
          if (!target.write(line)) {
            await once(target, "drain");
          }
        }
        lineEnd = pending.indexOf("\n");
      }
    }
    if (pending && !shouldSkipLine(pending)) {
      target.write(pending);
    }
    target.end();
    await once(target, "finish");
    await fs.promises.rename(tmpPath, outputPath);
    return removed;
  } catch (e) {
    source.destroy();
    target.destroy();
    await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
    throw e;
  }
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
      if (await rewritePgDumpForRestore(outputPath, tempDir)) {
        logger.info(`[db-backup] 已移除pg_dump输出中旧版本PostgreSQL不支持的SET transaction_timeout，确保备份可恢复`);
      }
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

const CERT_EXPIRING_DAYS = 30;

export type AdminMode = "enterprise" | "saas";

export type DatabaseBackupSummary = {
  database_version: string | null;
  admin_mode: AdminMode;
  user_count: number | null;
  user_enabled_count: number | null;
  project_count: number | null;
  project_enabled_count: number | null;
  pipeline_count: number | null;
  pipeline_enabled_count: number | null;
  last_pipeline_success_time: string | null;
  cert_count: number | null;
  cert_active_count: number | null;
  cert_inactive_count: number | null;
  cert_revoked_count: number | null;
  cert_expiring_30d_count: number | null;
};

export type CollectDatabaseSummaryOptions = {
  config: DbBackupConfig;
  dumpPath?: string;
  tempDir: string;
  logger: ILogger;
  timeoutMs?: number;
  signal?: AbortSignal;
  pgDumpPath?: string;
};


export function emptyDatabaseSummary(): DatabaseBackupSummary {
  return {
    database_version: null,
    admin_mode: "saas",
    user_count: null,
    user_enabled_count: null,
    project_count: null,
    project_enabled_count: null,
    pipeline_count: null,
    pipeline_enabled_count: null,
    last_pipeline_success_time: null,
    cert_count: null,
    cert_active_count: null,
    cert_inactive_count: null,
    cert_revoked_count: null,
    cert_expiring_30d_count: null,
  };
}

export function buildDatabaseSummaryQuery(type: DbBackupType, now = Date.now()) {
  const expiresAfter = Math.trunc(now);
  const expiresBefore = Math.trunc(now + CERT_EXPIRING_DAYS * 24 * 3600 * 1000);
  const expiringCondition = `status = 'active' AND expires_time > ${expiresAfter} AND expires_time <= ${expiresBefore}`;
  const commonCertColumns = `
    (SELECT COUNT(*) FROM cd_cert_info) AS cert_count,
    (SELECT COUNT(*) FROM cd_cert_info WHERE status = 'active') AS cert_active_count,
    (SELECT COUNT(*) FROM cd_cert_info WHERE status = 'inactive') AS cert_inactive_count,
    (SELECT COUNT(*) FROM cd_cert_info WHERE status = 'revoked') AS cert_revoked_count,
    (SELECT COUNT(*) FROM cd_cert_info WHERE ${expiringCondition}) AS cert_expiring_30d_count`;
  if (type === "sqlite") {
    const publicSettingColumn = "(SELECT setting FROM sys_settings WHERE key = 'sys.public' ORDER BY id DESC LIMIT 1) AS public_settings_json";
    return `SELECT
    sqlite_version() AS database_version,
    ${publicSettingColumn},
    (SELECT COUNT(*) FROM sys_user) AS user_count,
    (SELECT COUNT(*) FROM sys_user WHERE COALESCE(status, 1) = 1) AS user_enabled_count,
    (SELECT COUNT(*) FROM cd_project) AS project_count,
    (SELECT COUNT(*) FROM cd_project WHERE COALESCE(disabled, 0) = 0) AS project_enabled_count,
    (SELECT COUNT(*) FROM pi_pipeline) AS pipeline_count,
    (SELECT COUNT(*) FROM pi_pipeline WHERE COALESCE(disabled, 0) = 0) AS pipeline_enabled_count,
    COALESCE(CAST(strftime('%s', MAX(end_time)) AS INTEGER) * 1000, -1) AS last_pipeline_success_time_ms,
    ${commonCertColumns}
  FROM pi_history WHERE status = 'success'`;
  }
  if (type === "postgres") {
    const publicSettingColumn = "(SELECT setting FROM sys_settings WHERE key = 'sys.public' ORDER BY id DESC LIMIT 1) AS public_settings_json";
    return `SELECT
    version() AS database_version,
    ${publicSettingColumn},
    (SELECT COUNT(*) FROM sys_user) AS user_count,
    (SELECT COUNT(*) FROM sys_user WHERE COALESCE(status, 1) = 1) AS user_enabled_count,
    (SELECT COUNT(*) FROM cd_project) AS project_count,
    (SELECT COUNT(*) FROM cd_project WHERE COALESCE(disabled, false) = false) AS project_enabled_count,
    (SELECT COUNT(*) FROM pi_pipeline) AS pipeline_count,
    (SELECT COUNT(*) FROM pi_pipeline WHERE COALESCE(disabled, false) = false) AS pipeline_enabled_count,
    COALESCE((EXTRACT(EPOCH FROM MAX(end_time)) * 1000)::bigint, -1) AS last_pipeline_success_time_ms,
    ${commonCertColumns}
  FROM pi_history WHERE status = 'success'`;
  }
  const publicSettingColumn = "(SELECT setting FROM sys_settings WHERE `key` = 'sys.public' ORDER BY id DESC LIMIT 1) AS public_settings_json";
  return `SELECT
    VERSION() AS database_version,
    ${publicSettingColumn},
    (SELECT COUNT(*) FROM sys_user) AS user_count,
    (SELECT COUNT(*) FROM sys_user WHERE COALESCE(status, 1) = 1) AS user_enabled_count,
    (SELECT COUNT(*) FROM cd_project) AS project_count,
    (SELECT COUNT(*) FROM cd_project WHERE COALESCE(disabled, 0) = 0) AS project_enabled_count,
    (SELECT COUNT(*) FROM pi_pipeline) AS pipeline_count,
    (SELECT COUNT(*) FROM pi_pipeline WHERE COALESCE(disabled, 0) = 0) AS pipeline_enabled_count,
    COALESCE(CAST(UNIX_TIMESTAMP(MAX(end_time)) * 1000 AS SIGNED), -1) AS last_pipeline_success_time_ms,
    ${commonCertColumns}
  FROM pi_history WHERE status = 'success'`;
}

function toNullableCount(value: unknown): number | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const text = String(value).trim();
  if (text === "" || text.toUpperCase() === "NULL" || text === "\\N") {
    return null;
  }
  const num = Number(text);
  if (!Number.isFinite(num) || num < 0) {
    return null;
  }
  return Math.trunc(num);
}

function toNullableIsoTimeFromMs(value: unknown): string | null {
  const ms = toNullableCount(value);
  if (ms == null || ms <= 0) {
    return null;
  }
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date.toISOString();
}

function normalizeDatabaseVersion(type: DbBackupType, value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const text = String(value).trim();
  if (!text || text.toUpperCase() === "NULL" || text === "\\N") {
    return null;
  }
  if (type === "postgres") {
    const match = text.match(/PostgreSQL\s+[\d.]+/i);
    if (match) {
      return match[0];
    }
  }
  return text.slice(0, 200);
}

function parseAdminMode(value: unknown): AdminMode {
  if (value === null || value === undefined) {
    return "saas";
  }
  const text = String(value).trim();
  if (!text || text.toUpperCase() === "NULL" || text === "\\N") {
    return "saas";
  }
  try {
    const parsed = JSON.parse(text);
    return parsed?.adminMode === "enterprise" ? "enterprise" : "saas";
  } catch (e) {
    return "saas";
  }
}

export function parseDatabaseSummaryColumns(type: DbBackupType, columns: unknown[]): DatabaseBackupSummary {
  if (columns.length < 14) {
    throw new Error(`数据库摘要查询返回列数不足：${columns.length}`);
  }
  return {
    database_version: normalizeDatabaseVersion(type, columns[0]),
    admin_mode: parseAdminMode(columns[1]),
    user_count: toNullableCount(columns[2]),
    user_enabled_count: toNullableCount(columns[3]),
    project_count: toNullableCount(columns[4]),
    project_enabled_count: toNullableCount(columns[5]),
    pipeline_count: toNullableCount(columns[6]),
    pipeline_enabled_count: toNullableCount(columns[7]),
    last_pipeline_success_time: toNullableIsoTimeFromMs(columns[8]),
    cert_count: toNullableCount(columns[9]),
    cert_active_count: toNullableCount(columns[10]),
    cert_inactive_count: toNullableCount(columns[11]),
    cert_revoked_count: toNullableCount(columns[12]),
    cert_expiring_30d_count: toNullableCount(columns[13]),
  };
}

function parseDelimitedSummaryOutput(type: DbBackupType, stdout: string) {
  const line = stdout
    .split(/\r?\n/)
    .map(item => item.trimEnd())
    .find(item => item.length > 0);
  if (!line) {
    throw new Error("数据库摘要查询无返回结果");
  }
  return parseDatabaseSummaryColumns(type, line.split("\t"));
}


async function collectSqliteSummary(opts: CollectDatabaseSummaryOptions, query: string) {
  const dbPath = opts.dumpPath && fs.existsSync(opts.dumpPath) ? opts.dumpPath : opts.config.database;
  if (!dbPath || dbPath === ":memory:" || !fs.existsSync(dbPath)) {
    throw new Error("SQLite数据库文件不存在，无法采集备份摘要");
  }
  let DatabaseCtor: BetterSqliteConstructor | undefined;
  try {
    const module = (await import("better-sqlite3")) as unknown as { default?: BetterSqliteConstructor };
    DatabaseCtor = module.default;
  } catch (e) {
    if (!isSqliteNativeUnavailable(e)) {
      throw e;
    }
    DatabaseCtor = undefined;
  }
  if (DatabaseCtor) {
    let db: BetterSqliteDatabase;
    try {
      db = new DatabaseCtor(dbPath, { readonly: true, fileMustExist: true, timeout: 5000 });
    } catch (e) {
      if (!isSqliteNativeUnavailable(e)) {
        throw e;
      }
      opts.logger.warn("[db-backup] better-sqlite3不可用，尝试使用sqlite3命令行采集摘要");
      DatabaseCtor = undefined;
    }
    if (DatabaseCtor) {
      try {
        const row = db!.prepare(query).get();
        return parseDatabaseSummaryColumns("sqlite", [
          row.database_version,
          row.public_settings_json,
          row.user_count,
          row.user_enabled_count,
          row.project_count,
          row.project_enabled_count,
          row.pipeline_count,
          row.pipeline_enabled_count,
          row.last_pipeline_success_time_ms,
          row.cert_count,
          row.cert_active_count,
          row.cert_inactive_count,
          row.cert_revoked_count,
          row.cert_expiring_30d_count,
        ]);
      } finally {
        try {
          db!.close();
        } catch (e) {
          // ignore close failure
        }
      }
    }
  }
  const result = await runProcess({
    cmd: "sqlite3",
    args: ["-readonly", "-separator", "\t", dbPath, query],
    env: buildIsolatedEnv(),
    logger: opts.logger,
    captureStdout: true,
    timeoutMs: opts.timeoutMs || 30000,
    signal: opts.signal,
  });
  return parseDelimitedSummaryOutput("sqlite", result.stdout);
}

async function collectMysqlSummary(opts: CollectDatabaseSummaryOptions, query: string) {
  const config = opts.config;
  const candidates = config.type === "mariadb" ? ["mariadb", "mysql"] : ["mysql", "mariadb"];
  const ssl = await resolveSslConfig(config.ssl, opts.tempDir);
  return await withTempDir("certd_db_summary_", async credentialsDir => {
    const credentialsFile = await writeMysqlCredentialsFile(credentialsDir, config.password);
    const env = buildIsolatedEnv();
    for (const cmd of candidates) {
      let flavor: MysqlClientFlavor;
      try {
        flavor = await detectMysqlClientFlavor(cmd, credentialsFile, env, {
          config,
          logger: opts.logger,
          signal: opts.signal,
        });
      } catch (e) {
        if (isCommandNotFound(e)) {
          continue;
        }
        throw e;
      }
      const args = buildMysqlEngineCheckArgs({ config, credentialsFile, flavor, ssl, query });
      const result = await runProcess({
        cmd,
        args,
        env,
        logger: opts.logger,
        captureStdout: true,
        timeoutMs: opts.timeoutMs || 30000,
        signal: opts.signal,
        secrets: config.password ? [config.password] : [],
      });
      return parseDelimitedSummaryOutput(config.type, result.stdout);
    }
    throw new Error(`未找到可用的 MySQL 查询命令（${candidates.join(" / ")}）`);
  });
}

async function collectPostgresSummary(opts: CollectDatabaseSummaryOptions, query: string) {
  const config = opts.config;
  const ssl = await resolveSslConfig(config.ssl, opts.tempDir);
  const cmd = await resolvePsqlExecutable(opts.pgDumpPath);
  return await withTempDir("certd_db_summary_", async credentialsDir => {
    const credentialsFile = await writePgCredentialsFile(credentialsDir, config);
    const env = buildPgDumpEnv({ config, ssl, credentialsFile });
    const args = ["--no-password", "-v", "ON_ERROR_STOP=1", "-A", "-t", "-F", "\t"];
    if (config.host) {
      args.push(`--host=${config.host}`);
    }
    if (config.port) {
      args.push(`--port=${config.port}`);
    }
    if (config.username) {
      args.push(`--username=${config.username}`);
    }
    args.push(`--dbname=${config.database}`, "-c", query);
    const result = await runProcess({
      cmd,
      args,
      env,
      logger: opts.logger,
      captureStdout: true,
      timeoutMs: opts.timeoutMs || 30000,
      signal: opts.signal,
      secrets: config.password ? [config.password] : [],
    });
    return parseDelimitedSummaryOutput("postgres", result.stdout);
  });
}

export async function collectDatabaseSummary(opts: CollectDatabaseSummaryOptions): Promise<DatabaseBackupSummary> {
  try {
    const query = buildDatabaseSummaryQuery(opts.config.type);
    if (opts.config.type === "sqlite") {
      return await collectSqliteSummary(opts, query);
    }
    if (opts.config.type === "mysql" || opts.config.type === "mariadb") {
      return await collectMysqlSummary(opts, query);
    }
    if (opts.config.type === "postgres") {
      return await collectPostgresSummary(opts, query);
    }
    throw new Error(`不支持的数据库类型：${(opts.config as any).type}`);
  } catch (e: any) {
    opts.logger.warn(`[db-backup] 收集数据库摘要信息失败，摘要字段将留空：${e?.message || e}`);
    return emptyDatabaseSummary();
  }
}

export function formatDatabaseBackupSummary(summary: DatabaseBackupSummary) {
  const userText = summary.user_count == null ? "未知" : String(summary.user_count);
  const projectText = summary.project_count == null ? "未知" : String(summary.project_count);
  const pipelineText = summary.pipeline_count == null ? "未知" : String(summary.pipeline_count);
  const certText = summary.cert_count == null ? "未知" : String(summary.cert_count);
  const lastSuccessText = summary.last_pipeline_success_time || "无记录";
  const modeText = summary.admin_mode === "enterprise" ? "企业项目管理" : "SaaS模式";
  return `${modeText}，用户${userText}个，项目${projectText}个，流水线${pipelineText}条，最后成功运行：${lastSuccessText}，证书${certText}张`;
}
