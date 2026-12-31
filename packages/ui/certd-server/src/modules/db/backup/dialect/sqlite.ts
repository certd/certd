import fs from "node:fs";
import type { DbBackupDumpOptions } from "../common.js";
import { DbBackupUserError, buildIsolatedEnv, isCommandNotFound, runProcess } from "../common.js";
import { buildDatabaseSummaryQuery, parseDatabaseSummaryColumns, emptyDatabaseSummary } from "./summary.js";
import type { CollectDatabaseSummaryOptions, DatabaseBackupDialect, DatabaseRestoreDialect, DatabaseRestoreOptions } from "./types.js";

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii");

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
    db = new DatabaseCtor(opts.config.database, { readonly: true, fileMustExist: true, timeout: 5000 });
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
  const escapedOutputPath = opts.outputPath.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  let result;
  try {
    result = await runProcess({
      cmd: "sqlite3",
      args: [opts.config.database, `.backup "${escapedOutputPath}"`],
      env: buildIsolatedEnv(),
      logger: opts.logger,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    });
  } catch (e) {
    if (isCommandNotFound(e)) {
      throw new DbBackupUserError("SQLite一致性备份不可用：better-sqlite3加载失败且未找到sqlite3命令");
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
  if (!(await tryDumpWithBetterSqlite3(opts))) {
    await dumpWithSqlite3Cli(opts);
  }
}

async function collectSqliteSummary(opts: CollectDatabaseSummaryOptions) {
  const query = buildDatabaseSummaryQuery("sqlite");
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
  }
  if (DatabaseCtor) {
    let db: BetterSqliteDatabase | undefined;
    try {
      db = new DatabaseCtor(dbPath, { readonly: true, fileMustExist: true, timeout: 5000 });
      const row = db.prepare(query).get();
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
    } catch (e) {
      if (!isSqliteNativeUnavailable(e)) {
        throw e;
      }
    } finally {
      try {
        db?.close();
      } catch (e) {
        // 关闭连接失败不影响已读取的备份摘要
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
  const line = result.stdout
    .split(/\r?\n/)
    .map(item => item.trimEnd())
    .find(item => item.length > 0);
  if (!line) {
    return emptyDatabaseSummary();
  }
  return parseDatabaseSummaryColumns("sqlite", line.split("\t"));
}

async function restoreSqlite(opts: DatabaseRestoreOptions) {
  const targetPath = opts.config.database;
  if (!targetPath || targetPath === ":memory:") {
    throw new Error("SQLite数据库路径未配置或为内存数据库，无法恢复");
  }
  const headerHandle = await fs.promises.open(opts.dumpPath, "r");
  try {
    const header = Buffer.alloc(SQLITE_MAGIC.length);
    const { bytesRead } = await headerHandle.read(header, 0, header.length, 0);
    if (bytesRead < header.length || !header.equals(SQLITE_MAGIC)) {
      throw new Error("SQLite备份文件格式无效");
    }
  } finally {
    await headerHandle.close();
  }
  let restored = false;
  try {
    const module = (await import("better-sqlite3")) as unknown as { default?: BetterSqliteConstructor };
    if (module.default) {
      const db = new module.default(opts.dumpPath, { readonly: true, fileMustExist: true, timeout: 5000 });
      try {
        await db.backup(targetPath);
        restored = true;
      } finally {
        try {
          db.close();
        } catch (e) {
          // 备份已恢复时忽略连接关闭错误
        }
      }
    }
  } catch (e) {
    if (!isSqliteNativeUnavailable(e)) {
      throw e;
    }
    opts.logger.warn("better-sqlite3不可用，尝试使用sqlite3命令行恢复数据库");
  }
  if (!restored) {
    const escapedDumpPath = opts.dumpPath.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    try {
      await runProcess({ cmd: "sqlite3", args: [targetPath, `.restore "${escapedDumpPath}"`], env: buildIsolatedEnv(), logger: opts.logger, signal: opts.signal });
    } catch (e) {
      if (isCommandNotFound(e)) {
        throw new DbBackupUserError("SQLite恢复不可用：better-sqlite3加载失败且未找到sqlite3命令");
      }
      throw e;
    }
  }
}

const sqliteBackup: DatabaseBackupDialect = {
  name: "sqlite",
  types: ["sqlite"],
  backup: dumpSqlite,
  collectSummary: collectSqliteSummary,
};

const sqliteRestore: DatabaseRestoreDialect = {
  name: "sqlite",
  types: ["sqlite"],
  restore: restoreSqlite,
};

export { sqliteBackup, sqliteRestore };
