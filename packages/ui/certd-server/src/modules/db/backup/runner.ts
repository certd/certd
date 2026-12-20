import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import dayjs from "dayjs";
import type { ILogger } from "@certd/basic";
import type { DbBackupConfig } from "./config.js";
import { createDatabaseDump } from "./database-dump.js";
import { collectDatabaseSummary, formatDatabaseBackupSummary, type DatabaseBackupSummary } from "./summary.js";
import { buildBackupBaseName, createBackupArchive, isStandardBackupFileName, normalizeBackupSource, type BackupSource } from "./archive.js";
import type { BackupSigningKey, BackupManifestSigner } from "./signing.js";
import { encryptBackupArchive } from "./encryption.js";
import { getBackupProgramCommit, getCertdVersion } from "./program-info.js";
import { getDbBackupFileKind } from "./config.js";
import { hashFile } from "./hash.js";
import { withTempDir } from "./temp.js";
import { inspectBackupZipEncryption } from "./zip-verify.js";

export const DEFAULT_BACKUP_DIR = "certd_backup";
export const DEFAULT_FILE_PREFIX = "Certd_db_backup";

export type BackupEncryptionMode = "none" | "password" | "key";

export type PrepareDatabaseBackupOptions = {
  config: DbBackupConfig;
  tempDir: string;
  filePrefix?: string;
  withUpload?: boolean;
  backupPassword?: string;
  backupKey?: string;
  allowMysqlEngineCheckFailure?: boolean;
  pgDumpPath?: string;
  uniqueTag?: string;
  certdVersion?: string;
  certdCommit?: string | null;
  backupSource?: "pipeline" | "manual" | "prerestore";
  signingKey?: BackupSigningKey;
  signManifest?: BackupManifestSigner;
  uploadDir?: string;
  logger: ILogger;
  signal?: AbortSignal;
};

export type PreparedDatabaseBackup = {
  filename: string;
  path: string;
  size: number;
  sha256: string;
  summary: DatabaseBackupSummary;
  certdVersion?: string;
  certdCommit: string | null;
  encryption: BackupEncryptionMode;
  encryptionRequested?: BackupEncryptionMode;
  encryptionDowngraded?: boolean;
  encryptionFallbackReason?: string;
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
  encryption: BackupEncryptionMode | "unknown";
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
  return name.endsWith(".dump") || name.endsWith(".zip") || name.endsWith(".zip.enc");
}

const KEY_ARCHIVE_MAGIC = Buffer.from("CDBKKEY1", "ascii");

export async function detectLocalBackupEncryption(filePath: string): Promise<BackupEncryptionMode | "unknown"> {
  try {
    const handle = await fs.promises.open(filePath, "r");
    try {
      const buffer = Buffer.alloc(KEY_ARCHIVE_MAGIC.length);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead === buffer.length && buffer.equals(KEY_ARCHIVE_MAGIC)) {
        return "key";
      }
    } finally {
      await handle.close();
    }
    const zipEncryption = await inspectBackupZipEncryption(filePath);
    return zipEncryption === "password" ? "password" : "none";
  } catch (e) {
    return "unknown";
  }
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
    if (!entry.isFile()) {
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
    const encryption = await detectLocalBackupEncryption(filePath);
    // 标准后缀文件始终展示；改名/无后缀文件只要内容能被识别为备份归档也展示，交给用户预览与恢复
    if (!isBackupFileName(entry.name) && encryption === "unknown") {
      continue;
    }
    files.push({
      name: entry.name,
      size: fileStat.size,
      mtime: fileStat.mtime.toISOString(),
      encryption,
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
  const certdCommit = opts.certdCommit !== undefined ? opts.certdCommit : getBackupProgramCommit();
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
  const dbTmpFilename = config.type === "sqlite" ? `${backupBaseName}.sqlite` : `${backupBaseName}.sql`;
  const plainArchiveFilename = `${backupBaseName}.zip`;
  const passwordArchiveFilename = `${backupBaseName}-encrypt.zip`;
  const keyArchiveFilename = `${backupBaseName}-encrypt.zip.enc`;
  const backupPassword = String(opts.backupPassword || "");
  const backupKey = String(opts.backupKey || "").trim();
  const dbTmpPath = path.resolve(tempDir, dbTmpFilename);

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
  const buildArchive = async (archivePath: string, zipPassword?: string) => {
    const archive = await createBackupArchive({
      dumpPath: dbTmpPath,
      dumpFilename: dbTmpFilename,
      dbType: config.type,
      outputZipPath: archivePath,
      uploadDir,
      withUpload,
      zipPassword: zipPassword || undefined,
      databaseSummary,
      certdVersion: certdVersion !== "unknown" ? certdVersion : undefined,
      certdCommit,
      backupSource,
      signingKey: opts.signingKey,
      signManifest: opts.signManifest,
      logger,
    });
    if (zipPassword) {
      logger.info("数据库备份ZIP已启用AES-256密码保护");
    }
    logger.info(`数据库备份归档完成:${archivePath}，sha256:${archive.zipSha256}`);
    return archive;
  };

  let finalFilename: string;
  let finalPath: string;
  let finalSha256: string;
  let encryption: BackupEncryptionMode;
  let encryptionRequested: BackupEncryptionMode = "none";
  let encryptionDowngraded = false;
  let encryptionFallbackReason: string | undefined;
  if (backupKey) {
    encryptionRequested = "key";
    const plainArchivePath = path.resolve(tempDir, plainArchiveFilename);
    await buildArchive(plainArchivePath);
    const encryptedPath = path.resolve(tempDir, keyArchiveFilename);
    try {
      const encrypted = await encryptBackupArchive({
        inputPath: plainArchivePath,
        outputPath: encryptedPath,
        publicKey: backupKey,
        logger,
        signal,
      });
      await fs.promises.rm(plainArchivePath, { force: true });
      finalFilename = keyArchiveFilename;
      finalPath = encryptedPath;
      finalSha256 = encrypted.sha256;
      encryption = "key";
      logger.info(`数据库备份文件已使用RSA公钥加密:${encryptedPath}，sha256:${encrypted.sha256}`);
      if (backupPassword) {
        logger.info("已同时配置ZIP密码和RSA公钥，优先使用RSA公钥加密");
      }
    } catch (e: any) {
      await fs.promises.rm(plainArchivePath, { force: true }).catch(() => undefined);
      await fs.promises.rm(encryptedPath, { force: true }).catch(() => undefined);
      if (signal?.aborted) {
        throw e;
      }
      if (!backupPassword) {
        throw e;
      }
      encryptionDowngraded = true;
      encryptionFallbackReason = String(e?.message || e);
      logger.warn(`数据库备份RSA公钥加密失败，已降级使用ZIP密码加密：${encryptionFallbackReason}`);
      const passwordArchivePath = path.resolve(tempDir, passwordArchiveFilename);
      const archive = await buildArchive(passwordArchivePath, backupPassword);
      finalFilename = passwordArchiveFilename;
      finalPath = passwordArchivePath;
      finalSha256 = archive.zipSha256;
      encryption = "password";
    }
  } else if (backupPassword) {
    encryptionRequested = "password";
    const passwordArchivePath = path.resolve(tempDir, passwordArchiveFilename);
    const archive = await buildArchive(passwordArchivePath, backupPassword);
    finalFilename = passwordArchiveFilename;
    finalPath = passwordArchivePath;
    finalSha256 = archive.zipSha256;
    encryption = "password";
  } else {
    const plainArchivePath = path.resolve(tempDir, plainArchiveFilename);
    const archive = await buildArchive(plainArchivePath);
    finalFilename = plainArchiveFilename;
    finalPath = plainArchivePath;
    finalSha256 = archive.zipSha256;
    encryption = "none";
  }
  const stat = await fs.promises.stat(finalPath);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error("数据库备份压缩文件为空");
  }
  const actualEncryption = await detectLocalBackupEncryption(finalPath);
  if (actualEncryption !== encryption) {
    throw new Error(`备份文件实际加密方式(${actualEncryption})与预期(${encryption})不一致，已中止保存`);
  }
  return {
    filename: finalFilename,
    path: finalPath,
    size: stat.size,
    sha256: finalSha256,
    summary: databaseSummary,
    certdVersion: certdVersion !== "unknown" ? certdVersion : undefined,
    certdCommit,
    encryption,
    encryptionRequested,
    encryptionDowngraded,
    encryptionFallbackReason,
    createdAt: new Date().toISOString(),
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
