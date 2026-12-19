import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import JSZip from "jszip";
import type { ILogger } from "@certd/basic";
import type { DbBackupType } from "./config.js";
import { hashFile } from "./hash.js";
import { withTempDir } from "./temp.js";
import { verifyBackupZip } from "./zip-verify.js";
import { createWinZipAes256Zip, type WinZipAesEntry } from "./zip-aes.js";

export type BackupManifestFile = {
  name: string;
  size: number;
  sha256: string;
};

export type BackupManifest = {
  format_version: 1;
  database_type: DbBackupType;
  created_at: string;
  files: BackupManifestFile[];
};

type UploadFileEntry = {
  fullPath: string;
  manifestName: string;
  relativePath: string;
};

async function collectUploadFiles(uploadDir: string, logger: ILogger): Promise<UploadFileEntry[]> {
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
        manifestName: `upload/${relativePath}`,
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
  const before = await fs.promises.stat(sourcePath);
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
  await pipeline(fs.createReadStream(sourcePath), transform, fs.createWriteStream(destPath, { mode: 0o600 }));
  await fs.promises.chmod(destPath, 0o600);
  const after = await fs.promises.stat(sourcePath);
  if (isFileChanged(before, after)) {
    throw new Error(`文件在备份快照过程中发生变化，请重试：${sourcePath}`);
  }
  return { size, sha256: hash.digest("hex") };
}

async function createArchiveInSnapshotDir(opts: {
  dumpPath: string;
  dumpFilename: string;
  dbType: DbBackupType;
  outputZipPath: string;
  uploadDir?: string;
  withUpload: boolean;
  zipPassword?: string;
  logger: ILogger;
  snapshotDir: string;
}): Promise<{ manifest: BackupManifest; zipSize: number; zipSha256: string }> {
  const { dumpPath, dumpFilename, dbType, outputZipPath, uploadDir, withUpload, zipPassword, logger, snapshotDir } = opts;
  const dumpStatBefore = await fs.promises.stat(dumpPath);
  if (!dumpStatBefore.isFile() || dumpStatBefore.size === 0) {
    throw new Error("数据库备份文件为空或不存在");
  }
  const dumpHash = await hashFile(dumpPath);
  const manifestFiles: BackupManifestFile[] = [
    {
      name: dumpFilename,
      size: dumpHash.size,
      sha256: dumpHash.sha256,
    },
  ];

  const uploadSnapshotFiles: Array<{ snapshotPath: string; manifestName: string; size: number }> = [];
  const aesEntries: WinZipAesEntry[] = [{ name: dumpFilename, sourcePath: dumpPath, size: dumpHash.size }];
  const uploadDirExists = Boolean(withUpload && uploadDir && fs.existsSync(uploadDir));
  if (uploadDirExists) {
    const entries = await collectUploadFiles(uploadDir as string, logger);
    let index = 0;
    for (const entry of entries) {
      const snapshotPath = path.join(snapshotDir, `upload_${index}`);
      const fileHash = await snapshotFileWithHash(entry.fullPath, snapshotPath);
      manifestFiles.push({
        name: entry.manifestName,
        size: fileHash.size,
        sha256: fileHash.sha256,
      });
      uploadSnapshotFiles.push({ snapshotPath, manifestName: entry.manifestName, size: fileHash.size });
      aesEntries.push({ name: entry.manifestName, sourcePath: snapshotPath, size: fileHash.size });
      index++;
    }
  }

  const manifest: BackupManifest = {
    format_version: 1,
    database_type: dbType,
    created_at: new Date().toISOString(),
    files: manifestFiles,
  };

  if (zipPassword) {
    const manifestBuffer = Buffer.from(JSON.stringify(manifest, null, 2), "utf8");
    aesEntries.push({
      name: "manifest.json",
      content: manifestBuffer,
      size: manifestBuffer.length,
    });
    await createWinZipAes256Zip({
      outputPath: outputZipPath,
      entries: aesEntries,
      password: zipPassword,
      logger,
    });
  } else {
    const outputStream = fs.createWriteStream(outputZipPath);
    const zip = new JSZip();
    zip.file(dumpFilename, fs.createReadStream(dumpPath), { binary: true, compression: "DEFLATE" });
    if (uploadDirExists) {
      zip.folder("upload");
      for (const entry of uploadSnapshotFiles) {
        zip.file(entry.manifestName, fs.createReadStream(entry.snapshotPath), { binary: true, compression: "DEFLATE" });
      }
    }
    zip.file("manifest.json", JSON.stringify(manifest, null, 2));
    const zipStream = zip.generateNodeStream({
      type: "nodebuffer",
      streamFiles: true,
      compression: "DEFLATE",
    });
    await pipeline(zipStream, outputStream);
  }

  const verifiedManifest = await verifyBackupZip(outputZipPath, { password: zipPassword });
  if (JSON.stringify(verifiedManifest) !== JSON.stringify(manifest)) {
    throw new Error("备份ZIP归档校验失败：manifest与归档内容不一致");
  }
  const dumpStatAfter = await fs.promises.stat(dumpPath);
  if (isFileChanged(dumpStatBefore, dumpStatAfter)) {
    throw new Error("数据库备份文件在归档过程中发生变化");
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
