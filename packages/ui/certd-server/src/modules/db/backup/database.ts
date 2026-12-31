import fs from "node:fs";
import { getBackupDialect } from "./dialect/index.js";
import { emptyDatabaseSummary } from "./dialect/summary.js";
import type { CollectDatabaseSummaryOptions } from "./dialect/types.js";
import type { DbBackupDumpOptions } from "./common.js";

export async function createDatabaseDump(opts: DbBackupDumpOptions): Promise<void> {
  try {
    const dialect = await getBackupDialect(opts.config.type);
    await dialect.backup(opts);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(opts.outputPath);
    } catch (error) {
      throw new Error(`${opts.config.type} 数据库备份未生成备份文件`);
    }
    if (!stat.isFile() || stat.size === 0) {
      throw new Error(`${opts.config.type} 数据库备份文件为空`);
    }
  } catch (error) {
    await fs.promises.rm(opts.outputPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function collectDatabaseSummary(opts: CollectDatabaseSummaryOptions) {
  try {
    const dialect = await getBackupDialect(opts.config.type);
    return await dialect.collectSummary(opts);
  } catch (error) {
    opts.logger.warn(`[db-backup] 收集数据库摘要信息失败，摘要字段将留空：${(error as Error)?.message || error}`);
    return emptyDatabaseSummary();
  }
}

export type { AdminMode, DatabaseBackupSummary, CollectDatabaseSummaryOptions } from "./dialect/types.js";
export * from "./dialect/summary.js";
