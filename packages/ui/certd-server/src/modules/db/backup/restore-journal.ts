import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { ILogger } from "@certd/basic";

export type RestoreJournalState = "PREPARING" | "DB_RESTORED" | "UPLOAD_COMMITTED" | "COMPLETED" | "CRITICAL";

export type RestoreJournal = {
  version: 1;
  id: string;
  state: RestoreJournalState;
  startedAt: string;
  updatedAt: string;
  dbType: string;
  overwriteUploads: boolean;
  dataDir: string;
  uploadTempRoot?: string | null;
  uploadStagingDir?: string | null;
  uploadTargetRoot?: string | null;
  uploadDir?: string | null;
  uploadBackupDir?: string | null;
  uploadMode?: string | null;
  dbRestoreStarted?: boolean;
  lastError?: string | null;
};

const JOURNAL_FILE_NAME = ".db-restore-journal.json";

function getJournalPath(dataDir: string) {
  return path.join(path.resolve(dataDir), JOURNAL_FILE_NAME);
}

export async function readRestoreJournal(dataDir: string): Promise<RestoreJournal | null> {
  const journalPath = getJournalPath(dataDir);
  try {
    const raw = await fs.promises.readFile(journalPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== 1 || !parsed.state) {
      throw new Error("恢复日志格式无效");
    }
    return parsed as RestoreJournal;
  } catch (e: any) {
    if (e?.code === "ENOENT") {
      return null;
    }
    throw e;
  }
}

export async function writeRestoreJournal(dataDir: string, journal: RestoreJournal) {
  const journalPath = getJournalPath(dataDir);
  await fs.promises.mkdir(path.dirname(journalPath), { recursive: true });
  journal.updatedAt = new Date().toISOString();
  const tempPath = `${journalPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.promises.writeFile(tempPath, JSON.stringify(journal, null, 2), { mode: 0o600 });
    await fs.promises.rename(tempPath, journalPath);
  } catch (e) {
    await fs.promises.rm(tempPath, { force: true }).catch(() => undefined);
    throw e;
  }
}

export async function clearRestoreJournal(dataDir: string) {
  await fs.promises.rm(getJournalPath(dataDir), { force: true });
}

export function createRestoreJournal(opts: { dataDir: string; dbType: string; overwriteUploads: boolean; uploadMode?: string | null }): RestoreJournal {
  const now = new Date().toISOString();
  return {
    version: 1,
    id: crypto.randomUUID(),
    state: "PREPARING",
    startedAt: now,
    updatedAt: now,
    dbType: opts.dbType,
    overwriteUploads: opts.overwriteUploads,
    dataDir: path.resolve(opts.dataDir),
    uploadMode: opts.uploadMode || null,
    dbRestoreStarted: false,
  };
}

export async function updateRestoreJournalState(dataDir: string, journal: RestoreJournal, state: RestoreJournalState, extra?: Partial<RestoreJournal>) {
  journal.state = state;
  Object.assign(journal, extra || {});
  await writeRestoreJournal(dataDir, journal);
}

function isDirectChild(dataDir: string, target?: string | null) {
  if (!target) {
    return false;
  }
  const root = path.resolve(dataDir);
  const resolved = path.resolve(target);
  return resolved !== root && path.dirname(resolved) === root;
}

async function pathExists(target: string) {
  try {
    await fs.promises.lstat(target);
    return true;
  } catch (e: any) {
    if (e?.code === "ENOENT") {
      return false;
    }
    throw e;
  }
}

async function safeRemoveWorkspace(dataDir: string, target: string | null | undefined, logger: ILogger, expectedPrefix: string) {
  if (!isDirectChild(dataDir, target)) {
    return;
  }
  const resolved = path.resolve(target as string);
  if (!path.basename(resolved).startsWith(expectedPrefix)) {
    return;
  }
  await fs.promises.rm(resolved, { recursive: true, force: true }).catch(e => {
    logger.warn(`[db-backup] 清理未完成的恢复工作目录失败：${resolved}，${e?.message || e}`);
  });
}

async function finishOverwriteUploadCommit(journal: RestoreJournal, dataDir: string, logger: ILogger) {
  const uploadDir = journal.uploadDir || path.join(dataDir, "upload");
  const stagingDir = journal.uploadStagingDir || (journal.uploadTempRoot ? path.join(journal.uploadTempRoot, "upload") : null);
  const backupDir = journal.uploadBackupDir || (journal.uploadTempRoot ? path.join(journal.uploadTempRoot, "upload-original") : null);
  if (!isDirectChild(dataDir, uploadDir)) {
    throw new Error("恢复日志中的上传目录路径不安全");
  }
  const uploadExists = await pathExists(uploadDir);
  const stagingExists = stagingDir ? await pathExists(stagingDir) : false;
  const backupExists = backupDir ? await pathExists(backupDir) : false;
  if (uploadExists) {
    if (stagingExists && !backupExists) {
      // 崩溃发生在目录交换之前：按已备份的新上传目录完成发布，原目录先移入回滚材料目录
      const rollbackDir = backupDir || path.join(path.dirname(stagingDir as string), "upload-original");
      await fs.promises.rename(uploadDir, rollbackDir);
      await fs.promises.rename(stagingDir as string, uploadDir);
    } else if (!stagingExists && backupExists) {
      // 新上传目录已发布，旧目录已移入回滚材料目录，稍后由外层清理
      logger.info("[db-backup] 检测到恢复中断时上传目录已发布完成，保留新上传目录");
    } else if (!stagingExists && !backupExists) {
      // 原本无上传目录时，新上传目录已直接发布完成
      logger.info("[db-backup] 检测到恢复中断时新上传目录已发布完成（原目录不存在）");
    } else {
      throw new Error("恢复中断时原上传目录、新上传目录和回滚材料同时存在，目录状态不明确");
    }
  } else if (stagingExists) {
    // 原上传目录已移走但新目录尚未发布，直接完成剩余交换
    await fs.promises.rename(stagingDir as string, uploadDir);
    logger.info("[db-backup] 已补完成中断的上传目录发布");
  } else if (backupExists && backupDir) {
    await fs.promises.rename(backupDir, uploadDir);
    throw new Error("恢复中断时新上传目录缺失，已恢复原上传目录；数据库已恢复到目标备份，上传目录与数据库可能不一致");
  } else {
    throw new Error("恢复中断时上传目录状态不明确，无法自动确认新上传目录");
  }
  await safeRemoveWorkspace(dataDir, journal.uploadTempRoot, logger, ".upload-restore-");
}

export async function recoverInterruptedRestoreJournal(
  dataDir: string,
  logger: ILogger
): Promise<{ recovered: boolean; critical: boolean; reason?: string; journal?: RestoreJournal }> {
  const normalizedDataDir = path.resolve(dataDir);
  let journal: RestoreJournal | null;
  try {
    journal = await readRestoreJournal(normalizedDataDir);
  } catch (e: any) {
    const reason = `恢复日志无法解析，需人工检查数据库和上传目录：${e?.message || e}`;
    logger.error(`[db-backup] ${reason}`);
    return { recovered: true, critical: true, reason };
  }
  if (!journal) {
    return { recovered: false, critical: false };
  }
  try {
    if (journal.state === "COMPLETED") {
      await safeRemoveWorkspace(normalizedDataDir, journal.uploadTempRoot, logger, ".upload-restore-");
      await clearRestoreJournal(normalizedDataDir);
      return { recovered: true, critical: false, journal };
    }
    if (journal.state === "CRITICAL") {
      return {
        recovered: true,
        critical: true,
        reason: journal.lastError || "上次数据库恢复处于严重故障状态，需人工检查数据库和上传目录",
        journal,
      };
    }
    if (journal.state === "PREPARING") {
      if (journal.dbRestoreStarted !== true) {
        await safeRemoveWorkspace(normalizedDataDir, journal.uploadTempRoot, logger, ".upload-restore-");
        await safeRemoveWorkspace(normalizedDataDir, journal.uploadTargetRoot, logger, "upload");
        await clearRestoreJournal(normalizedDataDir);
        logger.info("[db-backup] 检测到上次数据库恢复在数据库写入前中断，已清理临时上传目录");
        return { recovered: true, critical: false, journal };
      }
      const reason = "上次数据库恢复在数据库写入阶段被意外中断，数据库可能只完成部分恢复，已进入写入保护状态；临时上传目录和恢复材料已保留，需人工检查处理";
      await updateRestoreJournalState(normalizedDataDir, journal, "CRITICAL", { lastError: reason });
      return { recovered: true, critical: true, reason, journal };
    }
    if (journal.state === "DB_RESTORED") {
      if (journal.overwriteUploads && (journal.uploadTempRoot || journal.uploadStagingDir || journal.uploadMode === "overwrite")) {
        if (journal.uploadMode === "none" || !journal.uploadDir) {
          await safeRemoveWorkspace(normalizedDataDir, journal.uploadTempRoot, logger, ".upload-restore-");
        } else {
          await finishOverwriteUploadCommit(journal, normalizedDataDir, logger);
        }
      } else if (journal.uploadTargetRoot) {
        if (!isDirectChild(normalizedDataDir, journal.uploadTargetRoot) || !(await pathExists(journal.uploadTargetRoot))) {
          throw new Error("恢复中断时暂存上传目录缺失");
        }
        await safeRemoveWorkspace(normalizedDataDir, journal.uploadTempRoot, logger, ".upload-restore-");
      }
      await updateRestoreJournalState(normalizedDataDir, journal, "UPLOAD_COMMITTED");
      await clearRestoreJournal(normalizedDataDir);
      logger.info(`[db-backup] 检测到上次数据库恢复在DB已恢复后中断，已校验/补完成上传目录一致性处理，恢复日志已清理`);
      return { recovered: true, critical: false, journal };
    }
    if (journal.state === "UPLOAD_COMMITTED") {
      await safeRemoveWorkspace(normalizedDataDir, journal.uploadTempRoot, logger, ".upload-restore-");
      await clearRestoreJournal(normalizedDataDir);
      logger.info("[db-backup] 检测到上次数据库恢复已完成上传目录发布，已清理恢复日志和临时回滚目录");
      return { recovered: true, critical: false, journal };
    }
    throw new Error(`未知的恢复日志状态：${journal.state}`);
  } catch (e: any) {
    const reason = `上次数据库恢复被意外中断，自动恢复失败：${e?.message || e}，数据库与上传目录可能不一致，需人工介入`;
    logger.error(`[db-backup] ${reason}`);
    try {
      journal.state = "CRITICAL";
      journal.lastError = reason;
      await writeRestoreJournal(normalizedDataDir, journal);
    } catch (writeError: any) {
      logger.error(`[db-backup] 写入恢复故障日志失败：${writeError?.message || writeError}`);
    }
    return { recovered: true, critical: true, reason, journal };
  }
}
