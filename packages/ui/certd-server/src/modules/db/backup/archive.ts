import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import JSZip from "jszip";
import type { ILogger } from "@certd/basic";
import type { DbBackupType } from "./config.js";
import { Crc32, crc32Buffer } from "./crc32.js";
import { createEncryptedZip, type EncryptedZipEntry } from "./zip-crypto.js";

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

export async function hashFile(filePath: string): Promise<{ size: number; sha256: string; crc32: number }> {
  return await new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const crc = new Crc32();
    let size = 0;
    const stream = fs.createReadStream(filePath);
    stream.on("data", chunk => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      hash.update(buffer);
      crc.update(buffer);
    });
    stream.on("error", reject);
    stream.on("end", () => {
      resolve({ size, sha256: hash.digest("hex"), crc32: crc.digest() });
    });
  });
}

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
  const { dumpPath, dumpFilename, dbType, outputZipPath, uploadDir, withUpload, zipPassword, logger } = opts;
  const dumpHash = await hashFile(dumpPath);
  const manifestFiles: BackupManifestFile[] = [
    {
      name: dumpFilename,
      size: dumpHash.size,
      sha256: dumpHash.sha256,
    },
  ];
  const encryptedEntries: EncryptedZipEntry[] = [
    {
      name: dumpFilename,
      sourcePath: dumpPath,
      size: dumpHash.size,
      crc32: dumpHash.crc32,
    },
  ];

  const uploadFiles: UploadFileEntry[] = [];
  const uploadDirExists = Boolean(withUpload && uploadDir && fs.existsSync(uploadDir));
  if (uploadDirExists) {
    const entries = await collectUploadFiles(uploadDir as string, logger);
    for (const entry of entries) {
      const fileHash = await hashFile(entry.fullPath);
      manifestFiles.push({
        name: entry.manifestName,
        size: fileHash.size,
        sha256: fileHash.sha256,
      });
      uploadFiles.push(entry);
      encryptedEntries.push({
        name: entry.manifestName,
        sourcePath: entry.fullPath,
        size: fileHash.size,
        crc32: fileHash.crc32,
      });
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
    encryptedEntries.push({
      name: "manifest.json",
      content: manifestBuffer,
      size: manifestBuffer.length,
      crc32: crc32Buffer(manifestBuffer),
    });
    await createEncryptedZip({
      outputPath: outputZipPath,
      entries: encryptedEntries,
      password: zipPassword,
      logger,
    });
  } else {
    const outputStream = fs.createWriteStream(outputZipPath);
    const zip = new JSZip();
    zip.file(dumpFilename, fs.createReadStream(dumpPath), { binary: true, compression: "DEFLATE" });
    if (uploadDirExists) {
      zip.folder("upload");
      for (const entry of uploadFiles) {
        zip.file(entry.manifestName, fs.createReadStream(entry.fullPath), { binary: true, compression: "DEFLATE" });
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
