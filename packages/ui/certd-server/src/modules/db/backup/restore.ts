import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ILogger } from "@certd/basic";
import type { DbBackupConfig, DbBackupType } from "./common.js";
import { withTempDir } from "./common.js";
import { getRestoreDialect } from "./dialect/index.js";
import {
  decryptBackupFile,
  detectBackupEncryption,
  extractBackupZipEntryToFile,
  listBackupZipEntries,
  verifyBackupZip,
  type BackupEncryption,
  type BackupManifest,
  type BackupZipLimits,
} from "./archive.js";
import { checkBackupInstanceIdentity, verifyBackupManifestSignature, type BackupInstanceCheck, type BackupSignatureState } from "./signing.js";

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

export type BackupArchiveAccess = {
  zipPath: string;
  manifest: BackupManifest;
  encryption: BackupEncryption;
  cleanup?: () => Promise<void>;
};

export type OpenBackupArchiveOptions = {
  filePath: string;
  password?: string;
  privateKey?: string;
  privateKeyPassphrase?: string;
  tempDir?: string;
  zipLimits?: Partial<BackupZipLimits>;
  timeoutMs?: number;
  logger: ILogger;
  signal?: AbortSignal;
};

type ResolvedBackupArchiveZip = {
  zipPath: string;
  password?: string;
  encryption: BackupEncryption;
  manifest: BackupManifest;
};

async function openBackupArchiveZip(opts: {
  filePath: string;
  tempDir: string;
  encryption?: BackupEncryption | "unknown";
  password?: string;
  privateKey?: string;
  privateKeyPassphrase?: string;
  zipLimits?: Partial<BackupZipLimits>;
  timeoutMs?: number;
}): Promise<ResolvedBackupArchiveZip> {
  const encryption = opts.encryption ?? (await detectBackupEncryption(opts.filePath));
  if (encryption === "unknown") {
    throw new Error("备份文件格式无效或不是支持的备份归档");
  }
  if (encryption === "password" && !opts.password) {
    throw new Error("备份ZIP已使用密码加密，请提供ZIP密码");
  }
  if (encryption === "key" && !opts.privateKey) {
    throw new Error("备份文件已使用RSA公钥加密，请提供对应私钥");
  }
  let zipPath = opts.filePath;
  if (encryption === "key") {
    zipPath = path.join(opts.tempDir, "decrypted_backup.zip");
    await decryptBackupFile({
      inputPath: opts.filePath,
      outputPath: zipPath,
      privateKey: opts.privateKey as string,
      passphrase: opts.privateKeyPassphrase,
    });
  }
  const zipPassword = encryption === "password" ? opts.password : undefined;
  const manifest = await verifyBackupZip(zipPath, {
    password: zipPassword,
    limits: opts.zipLimits,
    timeoutMs: opts.timeoutMs,
  });
  return {
    zipPath,
    password: zipPassword,
    encryption,
    manifest,
  };
}

export async function openBackupArchive(opts: OpenBackupArchiveOptions): Promise<BackupArchiveAccess> {
  const encryption = await detectBackupEncryption(opts.filePath);
  let tempDir = opts.tempDir;
  let createdTempDir = false;
  if (encryption === "key" && !tempDir) {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "certd_db_open_"));
    createdTempDir = true;
  }
  try {
    const opened = await openBackupArchiveZip({
      filePath: opts.filePath,
      tempDir: tempDir || "",
      encryption,
      password: opts.password,
      privateKey: opts.privateKey,
      privateKeyPassphrase: opts.privateKeyPassphrase,
      zipLimits: opts.zipLimits,
      timeoutMs: opts.timeoutMs,
    });
    return {
      zipPath: opened.zipPath,
      manifest: opened.manifest,
      encryption: opened.encryption,
      cleanup: createdTempDir
        ? async () => {
            await fs.promises.rm(tempDir as string, { recursive: true, force: true }).catch(() => undefined);
          }
        : undefined,
    };
  } catch (e) {
    if (createdTempDir && tempDir) {
      await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
    throw e;
  }
}

function isMysqlGroup(type: string) {
  return type === "mysql" || type === "mariadb";
}

export function isCompatibleDatabaseType(backupType: DbBackupType, currentType: DbBackupType) {
  if (backupType === currentType) {
    return true;
  }
  return isMysqlGroup(backupType) && isMysqlGroup(currentType);
}

export function isUploadEntryName(name: string) {
  return /^upload(?:-\d{8})?\//.test(name);
}

export function resolveDatabaseDumpFilename(manifest: BackupManifest, currentType: DbBackupType) {
  const files = (manifest.files || []).filter(file => file.name !== "manifest.json" && !isUploadEntryName(file.name));
  let expectedExt = ".sql";
  if (currentType === "sqlite") {
    expectedExt = ".sqlite";
  } else if (currentType === "mysql" || currentType === "mariadb") {
    expectedExt = ".mysql.jsonl";
  } else if (currentType === "postgres") {
    expectedExt = ".postgres.jsonl";
  }
  const matched = files.find(file => file.name.toLowerCase().endsWith(expectedExt));
  if (matched) {
    return matched.name;
  }
  if (files.length === 1 && currentType !== "postgres") {
    return files[0].name;
  }
  return null;
}

function formatUploadDateLabel(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}${month}${day}`;
}

function getUploadFolderName(entryName: string, manifest: BackupManifest) {
  const match = entryName.match(/^(upload(?:-\d{8})?)\//);
  if (!match) {
    return null;
  }
  if (match[1] !== "upload") {
    return match[1];
  }
  const createdAt = manifest.created_at ? new Date(manifest.created_at) : new Date();
  const date = Number.isNaN(createdAt.getTime()) ? new Date() : createdAt;
  return `upload-${formatUploadDateLabel(date)}`;
}

function getUploadRelativePath(entryName: string) {
  const index = entryName.indexOf("/");
  if (index < 0) {
    return null;
  }
  return entryName.slice(index + 1);
}

async function createUniqueUploadStagingDir(dataDir: string, baseName: string) {
  const safeBase = String(baseName || "upload-restore").replaceAll(/[^A-Za-z0-9._-]/g, "_");
  await fs.promises.mkdir(dataDir, { recursive: true });
  for (let index = 0; index < 100; index++) {
    const name = index === 0 ? safeBase : `${safeBase}-${index}`;
    const dir = path.join(dataDir, name);
    try {
      await fs.promises.mkdir(dir, { mode: 0o755 });
      return dir;
    } catch (e: any) {
      if (e?.code === "EEXIST") {
        continue;
      }
      throw e;
    }
  }
  throw new Error("无法创建唯一的上传文件恢复目录");
}

type SafeUploadTarget = {
  targetPath: string;
  dirProcPath: string;
  fileName: string;
  close: () => Promise<void>;
};

async function openSafeUploadTarget(rootDir: string, relativePath: string): Promise<SafeUploadTarget> {
  const segments = relativePath.split("/");
  const fileName = segments.pop();
  if (!fileName || fileName === "." || fileName === ".." || segments.some(seg => !seg || seg === "." || seg === "..")) {
    throw new Error("上传文件路径不合法");
  }
  const root = path.resolve(rootDir);
  let rootStat: fs.Stats | null = null;
  try {
    rootStat = await fs.promises.lstat(root);
  } catch (e: any) {
    if (e?.code !== "ENOENT") {
      throw e;
    }
  }
  if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
    throw new Error("上传文件目标目录不安全");
  }
  await fs.promises.mkdir(root, { recursive: true });
  const targetPath = path.resolve(root, ...segments, fileName);
  if (!targetPath.startsWith(root + path.sep)) {
    throw new Error("上传文件路径不合法");
  }

  if (process.platform === "linux" && fs.existsSync("/proc/self/fd")) {
    const openDirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | (fs.constants.O_NOFOLLOW ?? 0);
    let currentFd = await fs.promises.open(root, openDirFlags);
    const fds: fs.promises.FileHandle[] = [currentFd];
    const closeAll = async () => {
      for (const fd of fds.reverse()) {
        await fd.close().catch(() => undefined);
      }
    };
    try {
      for (const segment of segments) {
        if (!/^[A-Za-z0-9._ -]+$/.test(segment) || segment === "." || segment === "..") {
          throw new Error("上传文件目标目录不安全");
        }
        const parentProcPath = `/proc/self/fd/${currentFd.fd}`;
        let nextFd: fs.promises.FileHandle;
        try {
          nextFd = await fs.promises.open(`${parentProcPath}/${segment}`, openDirFlags);
        } catch (e: any) {
          if (e?.code !== "ENOENT") {
            throw new Error("上传文件目标目录不安全");
          }
          await fs.promises.mkdir(`${parentProcPath}/${segment}`, { mode: 0o755 });
          nextFd = await fs.promises.open(`${parentProcPath}/${segment}`, openDirFlags);
        }
        currentFd = nextFd;
        fds.push(currentFd);
      }
      return {
        targetPath,
        dirProcPath: `/proc/self/fd/${currentFd.fd}`,
        fileName,
        close: closeAll,
      };
    } catch (e) {
      await closeAll();
      throw e;
    }
  }

  // 非 Linux 环境的回退路径：逐级 lstat 拒绝符号链接目录
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat: fs.Stats | null = null;
    try {
      stat = await fs.promises.lstat(current);
    } catch (e: any) {
      if (e?.code !== "ENOENT") {
        throw e;
      }
    }
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error("上传文件目标目录不安全");
      }
    } else {
      await fs.promises.mkdir(current);
    }
  }
  return {
    targetPath,
    dirProcPath: path.dirname(targetPath),
    fileName,
    close: async () => undefined,
  };
}

async function publishExtractedUploadFile(tempPath: string, target: SafeUploadTarget, overwrite: boolean) {
  const targetPathInDir = `${target.dirProcPath}/${target.fileName}`;
  if (overwrite) {
    try {
      await fs.promises.rename(tempPath, targetPathInDir);
      return;
    } catch (e: any) {
      if (e?.code !== "EXDEV") {
        throw e;
      }
    }
    const partPath = `${target.dirProcPath}/.part-${crypto.randomBytes(4).toString("hex")}`;
    try {
      await fs.promises.copyFile(tempPath, partPath, fs.constants.COPYFILE_EXCL);
      await fs.promises.rename(partPath, targetPathInDir);
      await fs.promises.rm(tempPath, { force: true });
    } catch (e) {
      await fs.promises.rm(partPath, { force: true }).catch(() => undefined);
      throw e;
    }
    return;
  }
  try {
    await fs.promises.link(tempPath, targetPathInDir);
    await fs.promises.rm(tempPath, { force: true });
    return;
  } catch (e: any) {
    if (e?.code === "EEXIST") {
      throw new Error(`目标上传文件已存在，已阻止覆盖：${target.targetPath}`);
    }
    if (e?.code !== "EXDEV" && e?.code !== "EPERM" && e?.code !== "ENOSYS") {
      throw e;
    }
  }
  try {
    await fs.promises.copyFile(tempPath, targetPathInDir, fs.constants.COPYFILE_EXCL);
    await fs.promises.rm(tempPath, { force: true });
  } catch (e: any) {
    if (e?.code === "EEXIST") {
      throw new Error(`目标上传文件已存在，已阻止覆盖：${target.targetPath}`);
    }
    throw e;
  }
}

async function getLocalPathSize(targetPath: string): Promise<number> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(targetPath);
  } catch (e: any) {
    if (e?.code === "ENOENT") {
      return 0;
    }
    throw e;
  }
  if (stat.isSymbolicLink()) {
    return 0;
  }
  if (stat.isFile()) {
    return stat.size;
  }
  if (!stat.isDirectory()) {
    return 0;
  }
  let total = 0;
  const entries = await fs.promises.readdir(targetPath);
  for (const name of entries) {
    total += await getLocalPathSize(path.join(targetPath, name));
  }
  return total;
}

async function probeWritableDirectory(dirPath: string, label: string) {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(dirPath);
  } catch (e: any) {
    if (e?.code === "ENOENT") {
      throw new Error(`${label}不存在：${dirPath}`);
    }
    throw new Error(`无法检查${label}：${dirPath}（${e?.message || e}）`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`${label}不是有效目录：${dirPath}`);
  }
  const probePath = path.join(dirPath, `.certd-restore-probe-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(probePath, "wx", 0o600);
    await handle.write(Buffer.from([0x41]), 0, 1, 0);
    await handle.sync();
  } catch (e: any) {
    throw new Error(`${label}不可写：${dirPath}（${e?.message || e}）`);
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fs.promises.rm(probePath, { force: true }).catch(() => undefined);
  }
}

async function assertDirectorySpace(dirPath: string, label: string, requiredBytes: number) {
  if (!Number.isFinite(requiredBytes) || requiredBytes <= 0) {
    return;
  }
  let stat: any;
  try {
    stat = await (fs.promises as any).statfs(dirPath);
  } catch (e: any) {
    throw new Error(`无法检查${label}磁盘空间：${dirPath}（${e?.message || e}）`);
  }
  const bavail = Number(stat?.bavail ?? stat?.bfree ?? 0);
  const bsize = Number(stat?.bsize ?? 0);
  const availableBytes = bavail * bsize;
  if (Number.isFinite(availableBytes) && availableBytes < requiredBytes) {
    throw new Error(`${label}磁盘空间不足：需要约 ${requiredBytes} 字节，当前可用 ${availableBytes} 字节（${dirPath}）`);
  }
}

async function copyUploadDirectoryForStaging(sourceDir: string, destDir: string) {
  let rootStat: fs.Stats | null = null;
  try {
    rootStat = await fs.promises.lstat(sourceDir);
  } catch (e: any) {
    if (e?.code !== "ENOENT") {
      throw e;
    }
  }
  if (!rootStat) {
    await fs.promises.mkdir(destDir, { recursive: true, mode: 0o755 });
    return;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("当前上传文件目录不安全，无法执行覆盖恢复");
  }
  await fs.promises.mkdir(destDir, { recursive: true, mode: rootStat.mode & 0o777 });
  const entries = await fs.promises.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const sourcePath = path.join(sourceDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const stat = await fs.promises.lstat(sourcePath);
    if (stat.isSymbolicLink()) {
      throw new Error(`当前上传文件目录包含符号链接，已拒绝覆盖恢复：${entry.name}`);
    } else if (stat.isDirectory()) {
      await copyUploadDirectoryForStaging(sourcePath, destPath);
    } else if (stat.isFile()) {
      await fs.promises.copyFile(sourcePath, destPath, fs.constants.COPYFILE_EXCL);
      await fs.promises.chmod(destPath, stat.mode & 0o777);
    } else {
      throw new Error(`当前上传文件目录包含不支持的文件类型：${entry.name}`);
    }
  }
}

export type UploadRestoreResult = {
  mode: "staging" | "overwrite";
  dir: string;
  fileCount: number;
};

export async function restoreDatabaseFromBackup(opts: {
  filePath: string;
  config: DbBackupConfig;
  password?: string;
  privateKey?: string;
  privateKeyPassphrase?: string;
  overwriteUploads?: boolean;
  dataDir?: string;
  backupDir?: string;
  trustedSigningPublicKeys?: string[];
  zipLimits?: Partial<BackupZipLimits>;
  timeoutMs?: number;
  currentSigningInstanceId?: string;
  currentSigningKeyId?: string;
  acceptInstanceMismatchRisk?: boolean;
  beforeRestore?: (manifest: BackupManifest) => Promise<void>;
  logger: ILogger;
  signal?: AbortSignal;
}): Promise<{ manifest: BackupManifest; databaseFile: string; encryption: BackupEncryption; signature: BackupSignatureState; instanceCheck: BackupInstanceCheck; uploads?: UploadRestoreResult }> {
  const restoreTimeoutMs = opts.timeoutMs ?? 30 * 60 * 1000;
  const restoreDeadline = Date.now() + restoreTimeoutMs;
  const remainingTimeoutMs = () => {
    const remaining = restoreDeadline - Date.now();
    if (remaining <= 0) {
      throw new Error("数据库恢复超时");
    }
    return remaining;
  };
  return await withTempDir("certd_db_restore_", async tempDir => {
    await probeWritableDirectory(tempDir, "恢复临时目录");
    if (opts.config.type === "sqlite") {
      const dbPath = path.resolve(String(opts.config.database || ""));
      await probeWritableDirectory(path.dirname(dbPath), "SQLite数据库目录");
    }
    if (opts.backupDir) {
      await probeWritableDirectory(path.resolve(opts.backupDir), "备份目录");
    }
    const opened = await openBackupArchiveZip({
      filePath: opts.filePath,
      tempDir,
      password: opts.password,
      privateKey: opts.privateKey,
      privateKeyPassphrase: opts.privateKeyPassphrase,
      zipLimits: opts.zipLimits,
      timeoutMs: remainingTimeoutMs(),
    });
    const signature = verifyBackupManifestSignature(opened.manifest, opts.trustedSigningPublicKeys || []);
    if (signature.status === "invalid") {
      throw new Error(`备份数字签名校验失败（${signature.reason || "签名不匹配"}），内容可能已被篡改，禁止恢复`);
    }
    if (signature.status === "untrusted") {
      throw new Error(`备份签名公钥不受信任（${signature.reason || signature.keyId || ""}），请先在系统设置->备份与恢复->签名公钥管理中导入源实例的签名公钥`);
    }
    if (signature.status === "unsigned") {
      throw new Error("备份缺少数字签名，无法验证备份来源，禁止恢复");
    }
    const instanceCheck = checkBackupInstanceIdentity({
      current:
        opts.currentSigningInstanceId && opts.currentSigningKeyId
          ? { instanceId: opts.currentSigningInstanceId, keyId: opts.currentSigningKeyId }
          : null,
      signature: opened.manifest.signature,
    });
    if (instanceCheck.requiresConfirmation && opts.acceptInstanceMismatchRisk !== true) {
      const statusLabel: Record<string, string> = {
        different: "备份来自其他实例",
        key_changed: "同实例但签名密钥已变化",
        unknown: "无法确认备份来源或当前实例身份",
      };
      throw new Error(`备份实例身份检查未通过（${statusLabel[instanceCheck.status] || instanceCheck.status}），恢复后当前实例的系统设置和签名密钥可能被覆盖，恢复前自动备份需要源实例公钥重新信任；如确认知晓风险，请显式确认后重试`);
    }
    if (!isCompatibleDatabaseType(opened.manifest.database_type, opts.config.type)) {
      throw new Error(`备份数据库类型(${opened.manifest.database_type})与当前数据库类型(${opts.config.type})不一致，无法恢复`);
    }
    const databaseFile = resolveDatabaseDumpFilename(opened.manifest, opts.config.type);
    if (!databaseFile) {
      if (opts.config.type === "sqlite") {
        throw new Error("备份包中未找到SQLite数据库副本");
      }
      if (opts.config.type === "postgres") {
        throw new Error("PostgreSQL恢复需要包含 .postgres.jsonl 数据库导出文件的新格式备份");
      }
      throw new Error("备份包中未找到数据库导出文件");
    }
    const manifestFile = opened.manifest.files.find(file => file.name === databaseFile);
    if (!manifestFile) {
      throw new Error("备份清单中缺少数据库导出文件信息");
    }
    const uploadEntries = (await listBackupZipEntries(opened.zipPath, { limits: opts.zipLimits })).filter(file => isUploadEntryName(file.name));
    const dumpBytes = Math.max(0, Number(manifestFile.size || 0));
    const uploadBytes = uploadEntries.reduce((sum, file) => sum + Math.max(0, Number(file.size || 0)), 0);
    const restoreDataDir = path.resolve(opts.dataDir || path.resolve("data"));
    const overwriteUploads = opts.overwriteUploads === true;
    if (uploadEntries.length > 0) {
      try {
        await fs.promises.mkdir(restoreDataDir, { recursive: true });
      } catch (e: any) {
        throw new Error(`数据目录不可用：${restoreDataDir}（${e?.message || e}）`);
      }
      await probeWritableDirectory(restoreDataDir, "数据目录");
    }
    const existingUploadBytes = uploadEntries.length > 0 && overwriteUploads ? await getLocalPathSize(path.join(restoreDataDir, "upload")) : 0;
    await assertDirectorySpace(tempDir, "恢复临时目录", dumpBytes + uploadBytes);
    if (opts.config.type === "sqlite") {
      await assertDirectorySpace(path.dirname(path.resolve(String(opts.config.database || ""))), "SQLite数据库目录", dumpBytes);
    }
    if (uploadEntries.length > 0) {
      await assertDirectorySpace(restoreDataDir, "数据目录", uploadBytes + existingUploadBytes);
    }
    if (opts.backupDir) {
      const preRestoreEstimate = dumpBytes + Math.max(uploadBytes, existingUploadBytes) + 1024 * 1024;
      await assertDirectorySpace(path.resolve(opts.backupDir), "备份目录", preRestoreEstimate);
    }
    const dumpPath = path.join(tempDir, `restore_${opened.manifest.database_type === "sqlite" ? "db.sqlite" : "dump.sql"}`);
    const extracted = await extractBackupZipEntryToFile(opened.zipPath, databaseFile, dumpPath, {
      password: opened.password,
      limits: opts.zipLimits,
      timeoutMs: remainingTimeoutMs(),
    });
    if (extracted.size !== manifestFile.size || extracted.sha256 !== manifestFile.sha256) {
      throw new Error("数据库导出文件校验失败，备份包可能已损坏或被篡改");
    }
    const extractedUploads: Array<{ tempPath: string; folderName: string; relativePath: string }> = [];
    for (let index = 0; index < uploadEntries.length; index++) {
      const uploadEntry = uploadEntries[index];
      const folderName = getUploadFolderName(uploadEntry.name, opened.manifest);
      const relativePath = getUploadRelativePath(uploadEntry.name);
      if (!folderName || !relativePath) {
        throw new Error(`上传文件路径不合法：${uploadEntry.name}`);
      }
      const uploadTempPath = path.join(tempDir, `upload_entry_${index}`);
      const extractedUpload = await extractBackupZipEntryToFile(opened.zipPath, uploadEntry.name, uploadTempPath, {
        password: opened.password,
        limits: opts.zipLimits,
        timeoutMs: remainingTimeoutMs(),
      });
      if (extractedUpload.size !== uploadEntry.size) {
        throw new Error(`上传文件大小校验失败：${uploadEntry.name}`);
      }
      extractedUploads.push({ tempPath: uploadTempPath, folderName, relativePath });
    }

    const dataDir = restoreDataDir;
    let uploads: UploadRestoreResult | undefined;
    let uploadTempRoot: string | null = null;
    let uploadStagingDir: string | null = null;
    let uploadTargetRoot: string | null = null;
    let uploadTargetCommitted = false;
    let preserveUploadWorkspace = false;
    const uploadMode = extractedUploads.length > 0 ? (overwriteUploads ? "overwrite" : "staging") : "none";
    await fs.promises.mkdir(dataDir, { recursive: true });
    const restoreJournal = createRestoreJournal({
      dataDir,
      dbType: opts.config.type,
      overwriteUploads,
      uploadMode,
    });
    await writeRestoreJournal(dataDir, restoreJournal);
    const cleanupUploadWorkspace = async (force = false) => {
      if (preserveUploadWorkspace && !force) {
        return;
      }
      if (uploadTempRoot) {
        const tempRoot = uploadTempRoot;
        uploadTempRoot = null;
        await fs.promises.rm(tempRoot, { recursive: true, force: true }).catch(e => {
          opts.logger.warn(`[db-backup] 清理上传文件临时目录失败：${tempRoot}，${e?.message || e}`);
        });
      }
      if (!uploadTargetCommitted && uploadTargetRoot) {
        const targetRoot = uploadTargetRoot;
        uploadTargetRoot = null;
        await fs.promises.rm(targetRoot, { recursive: true, force: true }).catch(e => {
          opts.logger.warn(`[db-backup] 清理已解压上传文件目录失败：${targetRoot}，${e?.message || e}`);
        });
      }
    };

    try {
      // 上传文件先完整准备到独立目录，覆盖模式在 DB 恢复前完成全量克隆和覆盖预演，失败时数据库与现有上传目录均未改动
      if (extractedUploads.length > 0) {
        await fs.promises.mkdir(dataDir, { recursive: true });
        if (overwriteUploads) {
          uploadTempRoot = await fs.promises.mkdtemp(path.join(dataDir, ".upload-restore-"));
          await fs.promises.chmod(uploadTempRoot, 0o700);
          uploadStagingDir = path.join(uploadTempRoot, "upload");
          const currentUploadDir = path.join(dataDir, "upload");
          restoreJournal.uploadTempRoot = uploadTempRoot;
          restoreJournal.uploadStagingDir = uploadStagingDir;
          restoreJournal.uploadDir = currentUploadDir;
          restoreJournal.uploadBackupDir = path.join(uploadTempRoot, "upload-original");
          await writeRestoreJournal(dataDir, restoreJournal);
          await copyUploadDirectoryForStaging(currentUploadDir, uploadStagingDir);
          for (const item of extractedUploads) {
            const target = await openSafeUploadTarget(uploadStagingDir, item.relativePath);
            try {
              await publishExtractedUploadFile(item.tempPath, target, true);
            } finally {
              await target.close();
            }
          }
        } else {
          const folderNames = [...new Set(extractedUploads.map(item => item.folderName))];
          const singleFolder = folderNames.length === 1 ? folderNames[0] : null;
          uploadTargetRoot = singleFolder ? await createUniqueUploadStagingDir(dataDir, singleFolder) : await createUniqueUploadStagingDir(dataDir, "upload-restore");
          restoreJournal.uploadTargetRoot = uploadTargetRoot;
          await writeRestoreJournal(dataDir, restoreJournal);
          for (const item of extractedUploads) {
            const relativePath = singleFolder ? item.relativePath : `${item.folderName}/${item.relativePath}`;
            const target = await openSafeUploadTarget(uploadTargetRoot, relativePath);
            try {
              await publishExtractedUploadFile(item.tempPath, target, false);
            } finally {
              await target.close();
            }
          }
        }
      }

      if (opts.beforeRestore) {
        await opts.beforeRestore(opened.manifest);
      }
      restoreJournal.dbRestoreStarted = true;
      await writeRestoreJournal(dataDir, restoreJournal);
      const dialect = await getRestoreDialect(opts.config.type);
      await dialect.restore({
        dumpPath,
        config: opts.config,
        tempDir,
        timeoutMs: remainingTimeoutMs(),
        logger: opts.logger,
        signal: opts.signal,
      });
      await updateRestoreJournalState(dataDir, restoreJournal, "DB_RESTORED");

      if (extractedUploads.length > 0) {
        if (overwriteUploads) {
          const uploadDir = path.join(dataDir, "upload");
          const originalUploadBackupDir = path.join(uploadTempRoot!, "upload-original");
          let hasExistingUpload = false;
          try {
            await fs.promises.lstat(uploadDir);
            hasExistingUpload = true;
          } catch (e: any) {
            if (e?.code !== "ENOENT") {
              throw e;
            }
          }
          let movedOriginal = false;
          if (hasExistingUpload) {
            await fs.promises.rename(uploadDir, originalUploadBackupDir);
            movedOriginal = true;
          }
          try {
            await fs.promises.rename(uploadStagingDir!, uploadDir);
          } catch (e: any) {
            if (movedOriginal) {
              try {
                await fs.promises.rename(originalUploadBackupDir, uploadDir);
              } catch (rollbackError: any) {
                preserveUploadWorkspace = true;
                restoreJournal.state = "CRITICAL";
                restoreJournal.lastError = `上传文件目录发布失败（${e?.message || e}），且上传目录回滚失败：${rollbackError?.message || rollbackError}`;
                await writeRestoreJournal(dataDir, restoreJournal).catch(() => undefined);
                const criticalError: any = new Error(restoreJournal.lastError);
                criticalError.restoreCriticalFailure = true;
                throw criticalError;
              }
            }
            throw e;
          }
          uploads = { mode: "overwrite", dir: uploadDir, fileCount: extractedUploads.length };
          opts.logger.info(`[db-backup] 上传文件恢复完成 mode=overwrite dir=${uploadDir} files=${extractedUploads.length}`);
        } else {
          uploads = { mode: "staging", dir: uploadTargetRoot!, fileCount: extractedUploads.length };
          uploadTargetCommitted = true;
          opts.logger.info(`[db-backup] 上传文件恢复完成 mode=staging dir=${uploadTargetRoot} files=${extractedUploads.length}`);
        }
      }
      await updateRestoreJournalState(dataDir, restoreJournal, "UPLOAD_COMMITTED");
      await updateRestoreJournalState(dataDir, restoreJournal, "COMPLETED");
      await cleanupUploadWorkspace();
      await clearRestoreJournal(dataDir);
      return {
        manifest: opened.manifest,
        databaseFile,
        encryption: opened.encryption,
        signature,
        instanceCheck,
        uploads,
      };
    } catch (e: any) {
      if (e?.restoreCriticalFailure) {
        preserveUploadWorkspace = true;
        if (restoreJournal.state !== "CRITICAL") {
          restoreJournal.state = "CRITICAL";
          restoreJournal.lastError = String(e?.message || e);
          await writeRestoreJournal(dataDir, restoreJournal).catch(() => undefined);
        }
      } else if (restoreJournal.dbRestoreStarted !== true && restoreJournal.state === "PREPARING") {
        await clearRestoreJournal(dataDir).catch(() => undefined);
      }
      throw e;
    } finally {
      await cleanupUploadWorkspace();
    }
  });
}
