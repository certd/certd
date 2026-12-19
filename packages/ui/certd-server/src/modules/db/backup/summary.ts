import fs from "node:fs";
import path from "node:path";
import type { ILogger } from "@certd/basic";
import type { DbBackupConfig, DbBackupType } from "./config.js";
import { writeMysqlCredentialsFile, writePgCredentialsFile } from "./credentials.js";
import { buildMysqlEngineCheckArgs, detectMysqlClientFlavor, type MysqlClientFlavor } from "./mysql.js";
import { buildPgDumpEnv, resolvePgDumpExecutable } from "./postgres.js";
import { buildIsolatedEnv, isCommandNotFound, runProcess } from "./process-runner.js";
import { resolveSslConfig } from "./ssl.js";
import { withTempDir } from "./temp.js";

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

type BetterSqliteRow = Record<string, unknown>;
type BetterSqliteStatement = { get(): BetterSqliteRow };
type BetterSqliteDatabase = {
  prepare(sql: string): BetterSqliteStatement;
  close(): void;
};
type BetterSqliteConstructor = new (filename: string, options?: Record<string, unknown>) => BetterSqliteDatabase;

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

async function resolvePsqlExecutable(pgDumpPath?: string) {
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
