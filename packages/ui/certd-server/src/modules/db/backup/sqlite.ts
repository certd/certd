import fs from "node:fs";
import type { DbBackupDumpOptions } from "./config.js";
import { buildIsolatedEnv, isCommandNotFound, runProcess } from "./process-runner.js";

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

type BetterSqliteDatabase = {
  backup(destination: string): Promise<unknown>;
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
