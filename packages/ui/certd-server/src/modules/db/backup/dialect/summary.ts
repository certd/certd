import type { DbBackupType } from "../common.js";
import type { DatabaseBackupSummary, AdminMode } from "./types.js";

const CERT_EXPIRING_DAYS = 30;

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

export function parseDelimitedSummaryOutput(type: DbBackupType, stdout: string) {
  const line = stdout
    .split(/\r?\n/)
    .map(item => item.trimEnd())
    .find(item => item.length > 0);
  if (!line) {
    throw new Error("数据库摘要查询无返回结果");
  }
  return parseDatabaseSummaryColumns(type, line.split("\t"));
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
