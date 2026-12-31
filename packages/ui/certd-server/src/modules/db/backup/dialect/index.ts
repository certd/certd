import type { DbBackupType } from "../common.js";
import type { DatabaseBackupDialect, DatabaseRestoreDialect } from "./types.js";

type BackupDialectLoader = () => Promise<DatabaseBackupDialect>;
type RestoreDialectLoader = () => Promise<DatabaseRestoreDialect>;

const backupDialectLoaders: Record<DbBackupType, BackupDialectLoader> = {
  sqlite: async () => (await import("./sqlite.js")).sqliteBackup,
  mysql: async () => (await import("./mysql.js")).mysqlBackup,
  mariadb: async () => (await import("./mysql.js")).mysqlBackup,
  postgres: async () => (await import("./postgres.js")).postgresBackup,
};

const restoreDialectLoaders: Record<DbBackupType, RestoreDialectLoader> = {
  sqlite: async () => (await import("./sqlite.js")).sqliteRestore,
  mysql: async () => (await import("./mysql.js")).mysqlRestore,
  mariadb: async () => (await import("./mysql.js")).mysqlRestore,
  postgres: async () => (await import("./postgres.js")).postgresRestore,
};

export async function getBackupDialect(type: DbBackupType) {
  const loadDialect = backupDialectLoaders[type];
  if (!loadDialect) {
    throw new Error(`不支持的数据库类型，无法备份：${type}`);
  }
  return await loadDialect();
}

export async function getRestoreDialect(type: DbBackupType) {
  const loadDialect = restoreDialectLoaders[type];
  if (!loadDialect) {
    throw new Error(`不支持的数据库类型，无法恢复：${type}`);
  }
  return await loadDialect();
}

export * from "./types.js";
