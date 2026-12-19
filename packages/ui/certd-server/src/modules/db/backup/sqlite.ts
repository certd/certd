import fs from "node:fs";
import type { DbBackupDumpOptions } from "./config.js";
import { buildIsolatedEnv, isCommandNotFound, runProcess } from "./process-runner.js";

type BetterSqliteDatabase = {
  backup(destination: string): Promise<unknown>;
  close(): void;
};

type BetterSqliteConstructor = new (filename: string, options?: Record<string, unknown>) => BetterSqliteDatabase;

async function tryDumpWithBetterSqlite3(opts: DbBackupDumpOptions): Promise<boolean> {
  let DatabaseCtor: BetterSqliteConstructor | undefined;
  try {
    const module = (await import("better-sqlite3")) as unknown as { default?: BetterSqliteConstructor };
    DatabaseCtor = module.default;
  } catch (e) {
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
    opts.logger.warn("better-sqlite3初始化失败，尝试使用sqlite3命令行执行一致性备份");
    return false;
  }
  try {
    await db.backup(opts.outputPath);
  } finally {
    try {
      db.close();
    } catch (e) {
      // 关闭失败不影响已生成的备份文件
    }
  }
  await fs.promises.chmod(opts.outputPath, 0o600);
  return true;
}

async function dumpWithSqlite3Cli(opts: DbBackupDumpOptions) {
  const escapedOutputPath = opts.outputPath.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"");
  const env = buildIsolatedEnv();
  try {
    await runProcess({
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
  await fs.promises.chmod(opts.outputPath, 0o600);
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
