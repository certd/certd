import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Uint8ArrayReader, ZipWriter } from "@zip.js/zip.js";
import type { ILogger } from "@certd/basic";
import type { DbBackupType } from "./config.js";
import { hashFile } from "./hash.js";
import { withTempDir } from "./temp.js";
import { verifyBackupZip } from "./zip-verify.js";
import { normalizeZipEntryName } from "./zip-path.js";
import type { DatabaseBackupSummary } from "./summary.js";
import { createBackupManifestSignature, type BackupSigningKey, type BackupManifestSigner } from "./signing.js";

export type BackupSource = "pipeline" | "manual" | "prerestore";

export function normalizeBackupSource(source?: BackupSource | null): BackupSource {
  if (source === "pipeline" || source === "prerestore" || source === "manual") {
    return source;
  }
  return "manual";
}

export function inferBackupSourceFromFilename(filename: string): BackupSource | null {
  const match = String(filename || "").match(/_(pipeline|manual|prerestore)_/);
  if (!match) {
    return null;
  }
  return match[1] as BackupSource;
}

export function buildBackupBaseName(opts: {
  filePrefix: string;
  backupSource?: BackupSource | null;
  dateLabel: string;
  timeLabel: string;
  uniqueTag: string;
  versionLabel: string;
  dbKind: string;
}) {
  const source = normalizeBackupSource(opts.backupSource);
  return `${opts.filePrefix}_${source}_${opts.dateLabel}_${opts.timeLabel}_${opts.uniqueTag}_${opts.versionLabel}_${opts.dbKind}`;
}

export function isStandardBackupFileName(filename: string) {
  const lower = String(filename || "").toLowerCase();
  return lower.endsWith(".zip") || lower.endsWith(".zip.enc");
}

export type BackupManifestFile = {
  name: string;
  size: number;
  sha256: string;
};

export type BackupManifestSignature = {
  algorithm: "RSA-SHA256";
  signer: string;
  key_id: string;
  instance_id?: string;
  public_key_pem?: string;
  signed_at: string;
  value: string;
};

export type BackupManifest = {
  format_version: 1;
  database_type: DbBackupType;
  certd_version?: string;
  certd_commit?: string | null;
  backup_source?: BackupSource | null;
  created_at: string;
  database_summary?: DatabaseBackupSummary | null;
  files: BackupManifestFile[];
  signature?: BackupManifestSignature;
};

type UploadFileEntry = {
  fullPath: string;
  manifestName: string;
  relativePath: string;
};

function formatLocalDateLabel(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}${month}${day}`;
}

async function collectUploadFiles(uploadDir: string, uploadFolderName: string, logger: ILogger): Promise<UploadFileEntry[]> {
  const files: UploadFileEntry[] = [];
  async function walk(dir: string, relativeDir: string) {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        logger.warn("跳过上传目录中的符号链接：", fullPath);
        continue;
      }
      if (entry.isDirectory()) {
        await walk(fullPath, relativePath);
        continue;
      }
      if (!entry.isFile()) {
        logger.warn("跳过上传目录中的非普通文件：", fullPath);
        continue;
      }
      files.push({
        fullPath,
        relativePath,
        manifestName: `${uploadFolderName}/${relativePath}`,
      });
    }
  }
  await walk(uploadDir, "");
  return files;
}

function isFileChanged(before: fs.Stats, after: fs.Stats) {
  return before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino || before.dev !== after.dev;
}

async function snapshotFileWithHash(sourcePath: string, destPath: string): Promise<{ size: number; sha256: string }> {
  let preStat: fs.Stats;
  try {
    preStat = await fs.promises.lstat(sourcePath);
  } catch (e) {
    throw new Error(`源文件不存在或无法访问：${sourcePath}`);
  }
  if (!preStat.isFile()) {
    throw new Error(`源路径不是普通文件：${sourcePath}`);
  }
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(sourcePath, openFlags);
  } catch (e) {
    if ((e as any)?.code === "ELOOP") {
      throw new Error(`禁止备份符号链接文件：${sourcePath}`);
    }
    throw new Error(`源文件无法安全打开：${sourcePath}`);
  }
  try {
    const before = await handle.stat();
    if (!before.isFile()) {
      throw new Error(`源路径不是普通文件：${sourcePath}`);
    }
    if (before.dev !== preStat.dev || before.ino !== preStat.ino) {
      throw new Error(`文件在备份快照过程中发生变化，请重试：${sourcePath}`);
    }
    const hash = crypto.createHash("sha256");
    let size = 0;
    const transform = new Transform({
      transform(chunk, encoding, callback) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        hash.update(buffer);
        callback(null, buffer);
      },
    });
    const sourceStream = handle.createReadStream({ autoClose: false });
    await pipeline(sourceStream, transform, fs.createWriteStream(destPath, { mode: 0o600 }));
    await fs.promises.chmod(destPath, 0o600);
    const after = await handle.stat();
    if (isFileChanged(before, after)) {
      throw new Error(`文件在备份快照过程中发生变化，请重试：${sourcePath}`);
    }
    let pathStat: fs.Stats;
    try {
      pathStat = await fs.promises.lstat(sourcePath);
    } catch (e) {
      throw new Error(`文件在备份快照过程中发生变化，请重试：${sourcePath}`);
    }
    if (!pathStat.isFile() || pathStat.dev !== before.dev || pathStat.ino !== before.ino) {
      throw new Error(`文件在备份快照过程中发生变化，请重试：${sourcePath}`);
    }
    return { size, sha256: hash.digest("hex") };
  } finally {
    await handle.close();
  }
}

async function createArchiveInSnapshotDir(opts: {
  dumpPath: string;
  dumpFilename: string;
  dbType: DbBackupType;
  outputZipPath: string;
  uploadDir?: string;
  withUpload: boolean;
  zipPassword?: string;
  databaseSummary?: DatabaseBackupSummary | null;
  certdVersion?: string;
  certdCommit?: string | null;
  backupSource?: BackupSource | null;
  signingKey?: BackupSigningKey;
  signManifest?: BackupManifestSigner;
  logger: ILogger;
  snapshotDir: string;
}): Promise<{ manifest: BackupManifest; zipSize: number; zipSha256: string }> {
  const { dumpPath, dumpFilename, dbType, outputZipPath, uploadDir, withUpload, zipPassword, databaseSummary, certdVersion, certdCommit, backupSource, signingKey, signManifest, logger, snapshotDir } = opts;
  const dumpSnapshotPath = path.join(snapshotDir, "dump_snapshot");
  const dumpHash = await snapshotFileWithHash(dumpPath, dumpSnapshotPath);
  if (dumpHash.size === 0) {
    throw new Error("数据库备份文件为空或不存在");
  }
  const manifestFiles: BackupManifestFile[] = [
    {
      name: dumpFilename,
      size: dumpHash.size,
      sha256: dumpHash.sha256,
    },
  ];

  const uploadSnapshotFiles: Array<{ snapshotPath: string; manifestName: string; size: number }> = [];
  const zipEntries: Array<{ name: string; sourcePath?: string; content?: Buffer; size: number }> = [{ name: dumpFilename, sourcePath: dumpSnapshotPath, size: dumpHash.size }];
  const uploadDirExists = Boolean(withUpload && uploadDir && fs.existsSync(uploadDir));
  const uploadFolderName = `upload-${formatLocalDateLabel(new Date())}`;
  if (uploadDirExists) {
    const entries = await collectUploadFiles(uploadDir as string, uploadFolderName, logger);
    let index = 0;
    for (const entry of entries) {
      const manifestName = normalizeZipEntryName(entry.manifestName);
      const snapshotPath = path.join(snapshotDir, `upload_${index}`);
      const fileHash = await snapshotFileWithHash(entry.fullPath, snapshotPath);
      manifestFiles.push({
        name: manifestName,
        size: fileHash.size,
        sha256: fileHash.sha256,
      });
      uploadSnapshotFiles.push({ snapshotPath, manifestName, size: fileHash.size });
      zipEntries.push({ name: manifestName, sourcePath: snapshotPath, size: fileHash.size });
      index++;
    }
  }

  const manifest: BackupManifest = {
    format_version: 1,
    database_type: dbType,
    ...(certdVersion ? { certd_version: certdVersion } : {}),
    certd_commit: certdCommit ?? null,
    backup_source: backupSource ?? null,
    created_at: new Date().toISOString(),
    database_summary: databaseSummary ?? null,
    files: manifestFiles,
  };
  if (signManifest) {
    manifest.signature = await signManifest(manifest);
  } else if (signingKey) {
    manifest.signature = createBackupManifestSignature(manifest, signingKey);
  } else {
    throw new Error("缺少备份签名者，无法签署备份清单");
  }

  const manifestBuffer = Buffer.from(JSON.stringify(manifest, null, 2), "utf8");
  zipEntries.push({
    name: "manifest.json",
    content: manifestBuffer,
    size: manifestBuffer.length,
  });
  const outputStream = fs.createWriteStream(outputZipPath, { flags: "wx", mode: 0o600 });
  const zipWriterOptions: any = {
    useWebWorkers: false,
    bufferedWrite: false,
  };
  if (zipPassword) {
    zipWriterOptions.password = zipPassword;
    zipWriterOptions.encryptionStrength = 3;
    zipWriterOptions.zipCrypto = false;
  }
  const zipWriter = new ZipWriter(Writable.toWeb(outputStream), zipWriterOptions);
  try {
    for (const entry of zipEntries) {
      let reader: any;
      if (entry.content) {
        reader = new Uint8ArrayReader(entry.content);
      } else {
        reader = Readable.toWeb(fs.createReadStream(entry.sourcePath as string));
      }
      await zipWriter.add(entry.name, reader, { level: 6, uncompressedSize: entry.size });
    }
    await zipWriter.close();
    if (!outputStream.closed) {
      await new Promise<void>((resolve, reject) => {
        outputStream.once("close", () => resolve());
        outputStream.once("error", reject);
      });
    }
  } catch (e) {
    outputStream.destroy();
    await fs.promises.rm(outputZipPath, { force: true }).catch(() => undefined);
    throw e;
  }

  const verifiedManifest = await verifyBackupZip(outputZipPath, { password: zipPassword });
  if (JSON.stringify(verifiedManifest) !== JSON.stringify(manifest)) {
    throw new Error("备份ZIP归档校验失败：manifest与归档内容不一致");
  }
  const stat = await fs.promises.stat(outputZipPath);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error("数据库备份压缩文件为空");
  }
  const zipHash = await hashFile(outputZipPath);
  await fs.promises.chmod(outputZipPath, 0o600);
  return {
    manifest,
    zipSize: stat.size,
    zipSha256: zipHash.sha256,
  };
}

export async function createBackupArchive(opts: {
  dumpPath: string;
  dumpFilename: string;
  dbType: DbBackupType;
  outputZipPath: string;
  uploadDir?: string;
  withUpload: boolean;
  zipPassword?: string;
  databaseSummary?: DatabaseBackupSummary | null;
  certdVersion?: string;
  certdCommit?: string | null;
  backupSource?: BackupSource | null;
  signingKey?: BackupSigningKey;
  signManifest?: BackupManifestSigner;
  logger: ILogger;
}): Promise<{ manifest: BackupManifest; zipSize: number; zipSha256: string }> {
  try {
    return await withTempDir("certd_backup_snapshot_", async snapshotDir => {
      return await createArchiveInSnapshotDir({
        ...opts,
        snapshotDir,
      });
    });
  } catch (e) {
    await fs.promises.rm(opts.outputZipPath, { force: true }).catch(() => undefined);
    throw e;
  }
}
