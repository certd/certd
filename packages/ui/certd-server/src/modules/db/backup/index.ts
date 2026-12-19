import fs from "node:fs";
import type { DbBackupDumpOptions } from "./config.js";
import { dumpMysql } from "./mysql.js";
import { dumpPostgres } from "./postgres.js";
import { dumpSqlite } from "./sqlite.js";

export * from "./config.js";
export * from "./temp.js";
export * from "./process-runner.js";
export * from "./credentials.js";
export * from "./ssl.js";
export * from "./archive.js";
export * from "./encryption.js";
export * from "./crc32.js";
export * from "./hash.js";
export * from "./zip-verify.js";
export * from "./zip-path.js";
export * from "./mysql.js";
export * from "./postgres.js";
export * from "./summary.js";
export * from "./program-info.js";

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
