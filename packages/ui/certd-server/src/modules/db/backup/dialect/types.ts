import type { ILogger } from "@certd/basic";
import type { DbBackupConfig, DbBackupDumpOptions, DbBackupType } from "../common.js";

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
};

export type DatabaseRestoreOptions = {
  dumpPath: string;
  config: DbBackupConfig;
  tempDir: string;
  timeoutMs?: number;
  logger: ILogger;
  signal?: AbortSignal;
};

export type MysqlClientFlavor = "mysql" | "mariadb";

export interface DatabaseBackupDialect {
  readonly name: "sqlite" | "mysql" | "postgres";
  readonly types: readonly DbBackupType[];
  backup(opts: DbBackupDumpOptions): Promise<void>;
  collectSummary(opts: CollectDatabaseSummaryOptions): Promise<DatabaseBackupSummary>;
}

export interface DatabaseRestoreDialect {
  readonly name: "sqlite" | "mysql" | "postgres";
  readonly types: readonly DbBackupType[];
  restore(opts: DatabaseRestoreOptions): Promise<void>;
}

export type DatabaseDialect = DatabaseBackupDialect & DatabaseRestoreDialect;
