import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import dayjs from "dayjs";
import type { ILogger } from "@certd/basic";
import { getCertdVersion, getDbBackupFileKind, hashFile, withTempDir, type DbBackupConfig } from "./common.js";
import { collectDatabaseSummary, createDatabaseDump, formatDatabaseBackupSummary, type DatabaseBackupSummary } from "./database.js";
import {
  buildBackupBaseName,
  createBackupArchive,
  detectBackupEncryption,
  encryptBackupFile,
  isStandardBackupFileName,
  loadBackupPublicKey,
  normalizeBackupSource,
  type BackupEncryption,
  type BackupEncryptionInfo,
  type BackupSource,
} from "./archive.js";
import type { BackupSigningKey, BackupManifestSigner } from "./signing.js";
import { createBackupEnvelope, type BackupEnvelopeSigner } from "./envelope.js";

export const DEFAULT_BACKUP_DIR = "certd_backup";
export const DEFAULT_FILE_PREFIX = "Certd_db_backup";

export type PrepareDatabaseBackupOptions = {
  config: DbBackupConfig;
  tempDir: string;
  filePrefix?: string;
  withUpload?: boolean;
  allowMysqlEngineCheckFailure?: boolean;
  pgDumpPath?: string;
  uniqueTag?: string;
  certdVersion?: string;
  backupSource?: BackupSource;
  backupPassword?: string;
  backupKey?: string;
  signingKey?: BackupSigningKey;
  signManifest?: BackupManifestSigner;
  signEnvelope?: BackupEnvelopeSigner;
  uploadDir?: string;
  logger: ILogger;
  signal?: AbortSignal;
};

export type PreparedDatabaseBackup = {
  filename: string;
  path: string;
  size: number;
  sha256: string;
  encryption: BackupEncryption;
  summary: DatabaseBackupSummary;
  certdVersion?: string;
  createdAt: string;
};

export type LocalBackupSaveOptions = {
  sourcePath: string;
  backupDir: string;
  backupPath: string;
  filePrefix: string;
  backupSource?: BackupSource;
  retainDays: number;
  logger: ILogger;
};

export type RunLocalDatabaseBackupOptions = Omit<PrepareDatabaseBackupOptions, "tempDir"> & {
  backupDir?: string;
  retainDays?: number;
};

export type DatabaseBackupFileItem = {
  name: string;
  size: number;
  mtime: string;
  encryption: BackupEncryptionInfo;
  filenameModified: boolean;
};

export function normalizeBackupFilePrefix(value?: string) {
  const filePrefix = String(value || DEFAULT_FILE_PREFIX);
  if (!/^[A-Za-z0-9._-]+$/.test(filePrefix)) {
    throw new Error("备份文件前缀格式无效");
  }
  return filePrefix;
}

export function normalizeRetainDays(value?: any) {
  if (value === undefined || value === null || value === "") {
    return 0;
  }
  const days = Number(value);
  if (!Number.isInteger(days) || days < 0) {
    throw new Error("保留天数必须是非负整数");
  }
  return days;
}

export function resolveLocalBackupDir(backupDir?: string) {
  const dir = String(backupDir || DEFAULT_BACKUP_DIR).trim();
  if (!dir) {
    return path.resolve(process.cwd(), "data", DEFAULT_BACKUP_DIR);
  }
  if (path.isAbsolute(dir)) {
    return path.resolve(dir);
  }
  return path.resolve(process.cwd(), "data", dir);
}

function isBackupFileName(name: string) {
  return name.endsWith(".dump") || name.endsWith(".zip") || name.endsWith(".zip.enc") || name.endsWith(".zip.cdbk") || name.endsWith(".enc.cdbk");
}

export async function listLocalBackupFiles(opts: { backupDir?: string } = {}) {
  const dir = resolveLocalBackupDir(opts.backupDir);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(dir);
  } catch (e: any) {
    if (e?.code === "ENOENT") {
      return { dir, resolvedDir: dir, exists: false, files: [] as DatabaseBackupFileItem[] };
    }
    throw e;
  }
  if (!stat.isDirectory()) {
    throw new Error("备份目录不是有效目录");
  }
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  const files: DatabaseBackupFileItem[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !isBackupFileName(entry.name)) {
      continue;
    }
    const filePath = path.join(dir, entry.name);
    let fileStat: fs.Stats;
    try {
      fileStat = await fs.promises.lstat(filePath);
    } catch (e) {
      continue;
    }
    if (!fileStat.isFile()) {
      continue;
    }
    files.push({
      name: entry.name,
      size: fileStat.size,
      mtime: fileStat.mtime.toISOString(),
      encryption: await detectBackupEncryption(filePath),
      filenameModified: !isStandardBackupFileName(entry.name),
    });
  }
  files.sort((a, b) => Date.parse(b.mtime) - Date.parse(a.mtime));
  return { dir, resolvedDir: dir, exists: true, files };
}

export async function prepareDatabaseBackup(opts: PrepareDatabaseBackupOptions): Promise<PreparedDatabaseBackup> {
  const { config, tempDir, logger, signal } = opts;
  const filePrefix = normalizeBackupFilePrefix(opts.filePrefix);
  const certdVersion = opts.certdVersion ?? getCertdVersion();
  const versionLabel = certdVersion && certdVersion !== "unknown" ? `v${certdVersion.replace(/^v/i, "")}` : "vunknown";
  const dbKind = getDbBackupFileKind(config.type);
  const backupSource = normalizeBackupSource(opts.backupSource);
  const now = dayjs();
  const dateLabel = now.format("YYYYMMDD");
  const timeLabel = now.format("HHmmss_SSS");
  const rawTag = String(opts.uniqueTag || "").replaceAll(/[^A-Za-z0-9]/g, "");
  const uniqueTag = rawTag.length >= 8 ? rawTag.slice(-8) : crypto.randomBytes(4).toString("hex");
  const backupBaseName = buildBackupBaseName({
    filePrefix,
    backupSource,
    dateLabel,
    timeLabel,
    uniqueTag,
    versionLabel,
    dbKind,
  });
  const backupPassword = String(opts.backupPassword || "");
  const backupKey = String(opts.backupKey || "").trim();
  let encryption: BackupEncryption = "none";
  if (backupKey) {
    loadBackupPublicKey(backupKey);
    encryption = "key";
  } else if (backupPassword) {
    encryption = "password";
  }
  const dbTmpFilename = config.type === "sqlite" ? `${backupBaseName}.sqlite` : `${backupBaseName}.sql`;
  const databaseFilename = config.type === "sqlite" ? path.basename(config.database) : `${String(config.database).replaceAll(/[^A-Za-z0-9._-]/g, "_")}.sql`;
  const archiveBaseName = encryption === "none" ? backupBaseName : `${backupBaseName}-encrypt`;
  const payloadFilename = encryption === "key" ? `${archiveBaseName}.zip.enc` : `${archiveBaseName}.zip`;
  const archiveFilename = encryption === "key" ? `${archiveBaseName}.enc.cdbk` : `${archiveBaseName}.zip.cdbk`;
  const dbTmpPath = path.resolve(tempDir, dbTmpFilename);
  const rawArchiveFilename = encryption === "key" ? `${backupBaseName}.zip` : payloadFilename;
  const rawArchivePath = path.resolve(tempDir, rawArchiveFilename);
  const payloadPath = path.resolve(tempDir, payloadFilename);
  const finalArchivePath = path.resolve(tempDir, archiveFilename);

  await createDatabaseDump({
    config,
    outputPath: dbTmpPath,
    tempDir,
    logger,
    signal,
    allowMysqlEngineCheckFailure: opts.allowMysqlEngineCheckFailure,
    pgDumpPath: opts.pgDumpPath,
  });

  const databaseSummary = await collectDatabaseSummary({
    config,
    dumpPath: dbTmpPath,
    tempDir,
    logger,
    signal,
    pgDumpPath: opts.pgDumpPath,
  });
  logger.info(`数据库备份摘要：${formatDatabaseBackupSummary(databaseSummary)}`);

  const uploadDir = opts.uploadDir ?? path.resolve("data", "upload");
  const withUpload = opts.withUpload !== false;
  const archive = await createBackupArchive({
    dumpPath: dbTmpPath,
    dumpFilename: databaseFilename,
    dbType: config.type,
    outputZipPath: rawArchivePath,
    uploadDir,
    withUpload,
    databaseSummary,
    certdVersion: certdVersion !== "unknown" ? certdVersion : undefined,
    backupSource,
    zipPassword: encryption === "password" ? backupPassword : undefined,
    signingKey: opts.signingKey,
    signManifest: opts.signManifest,
    logger,
  });
  logger.info(`数据库备份归档完成:${rawArchivePath}，sha256:${archive.zipSha256}`);

  if (encryption === "key") {
    try {
      const encrypted = await encryptBackupFile({
        inputPath: rawArchivePath,
        outputPath: payloadPath,
        publicKey: backupKey,
      });
      logger.info(`数据库备份文件已使用RSA公钥加密:${payloadPath}，sha256:${encrypted.sha256}`);
    } finally {
      // 无论RSA加密成功或失败，都立即删除临时明文ZIP，避免残留或误用
      await fs.promises.rm(rawArchivePath, { force: true }).catch(() => undefined);
    }
  }

  const createdAt = now.toISOString();
  let envelopeCreated = false;
  let finalSha256: string;
  try {
    if (opts.signEnvelope) {
      await opts.signEnvelope({
        inputPath: payloadPath,
        outputPath: finalArchivePath,
        encryptionMode: encryption,
        createdAt,
      });
    } else if (opts.signingKey) {
      await createBackupEnvelope({
        inputPath: payloadPath,
        outputPath: finalArchivePath,
        signingKey: opts.signingKey,
        encryptionMode: encryption,
        createdAt,
      });
    } else {
      throw new Error("缺少备份外层签名者，无法生成备份文件");
    }
    envelopeCreated = true;
    const finalHash = await hashFile(finalArchivePath);
    finalSha256 = finalHash.sha256;
  } catch (e) {
    await fs.promises.rm(finalArchivePath, { force: true }).catch(() => undefined);
    await fs.promises.rm(payloadPath, { force: true }).catch(() => undefined);
    throw e;
  } finally {
    if (envelopeCreated) {
      await fs.promises.rm(payloadPath, { force: true }).catch(() => undefined);
    }
  }

  const stat = await fs.promises.stat(finalArchivePath);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error("数据库备份文件为空");
  }
  return {
    filename: archiveFilename,
    path: finalArchivePath,
    size: stat.size,
    sha256: finalSha256,
    encryption,
    summary: databaseSummary,
    certdVersion: certdVersion !== "unknown" ? certdVersion : undefined,
    createdAt,
  };
}

export async function saveLocalBackupFile(opts: LocalBackupSaveOptions) {
  const { sourcePath, filePrefix, retainDays, logger } = opts;
  const backupSource = normalizeBackupSource(opts.backupSource);
  let backupPath = opts.backupPath;
  if (!path.isAbsolute(backupPath)) {
    backupPath = path.join("./data/", backupPath);
  }
  const dir = path.dirname(backupPath);
  if (!fs.existsSync(dir)) {
    await fs.promises.mkdir(dir, { recursive: true });
  }
  backupPath = path.resolve(backupPath);
  const tempPath = `${backupPath}.part-${crypto.randomBytes(4).toString("hex")}`;
  try {
    await fs.promises.copyFile(sourcePath, tempPath);
    const sourceHash = await hashFile(sourcePath);
    const targetHash = await hashFile(tempPath);
    if (sourceHash.size !== targetHash.size || sourceHash.sha256 !== targetHash.sha256) {
      throw new Error("本地备份文件写入后完整性校验失败");
    }
    try {
      await fs.promises.link(tempPath, backupPath);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        throw new Error(`本地备份文件已存在：${backupPath}`);
      }
      if (code === "EPERM" || code === "ENOSYS" || code === "EXDEV" || code === "EACCES") {
        await fs.promises.copyFile(tempPath, backupPath, fs.constants.COPYFILE_EXCL);
      } else {
        throw e;
      }
    }
  } finally {
    await fs.promises.rm(tempPath, { force: true }).catch(() => undefined);
  }
  logger.info("备份文件路径：", backupPath);

  if (retainDays > 0) {
    logger.info("开始删除过期备份文件");
    const files = await fs.promises.readdir(dir);
    const now = Date.now();
    let count = 0;
    for (const file of files) {
      if (!file.startsWith(`${filePrefix}_${backupSource}_`) || !isBackupFileName(file)) {
        continue;
      }
      const filePath = path.join(dir, file);
      let stat: fs.Stats;
      try {
        stat = await fs.promises.lstat(filePath);
      } catch (e) {
        continue;
      }
      if (!stat.isFile()) {
        continue;
      }
      if (now - stat.mtimeMs > retainDays * 24 * 60 * 60 * 1000) {
        await fs.promises.unlink(filePath);
        count++;
        logger.info("删除过期备份文件：", filePath);
      }
    }
    logger.info("删除过期备份文件数:", count);
  }
  return backupPath;
}

export async function runLocalDatabaseBackup(opts: RunLocalDatabaseBackupOptions) {
  const filePrefix = normalizeBackupFilePrefix(opts.filePrefix);
  const retainDays = normalizeRetainDays(opts.retainDays);
  const backupDir = opts.backupDir || DEFAULT_BACKUP_DIR;
  return await withTempDir("certd_backup_", async tempDir => {
    const prepared = await prepareDatabaseBackup({
      ...opts,
      tempDir,
      filePrefix,
    });
    const backupFilePath = path.join(backupDir, prepared.filename);
    const finalPath = await saveLocalBackupFile({
      sourcePath: prepared.path,
      backupDir,
      backupPath: backupFilePath,
      filePrefix,
      backupSource: normalizeBackupSource(opts.backupSource),
      retainDays,
      logger: opts.logger,
    });
    return {
      ...prepared,
      path: finalPath,
    };
  });
}
