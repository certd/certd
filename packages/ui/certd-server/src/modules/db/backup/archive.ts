import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Reader, Uint8ArrayReader, ZipReader, ZipWriter, type Entry, type FileEntry } from "@zip.js/zip.js";
import type { ILogger } from "@certd/basic";
import type { DbBackupType } from "./common.js";
import { hashFile, normalizeZipEntryName, withTempDir } from "./common.js";
import type { DatabaseBackupSummary } from "./database.js";
import { createBackupManifestSignature, type BackupSigningKey, type BackupManifestSigner } from "./signing.js";
import { inspectBackupEnvelope, isBackupEnvelope, verifyBackupEnvelope } from "./envelope.js";

export type BackupSource = "timer" | "manual" | "prerestore";

export type BackupEncryption = "none" | "password" | "key";
export type BackupEncryptionInfo = BackupEncryption | "unknown";

export function normalizeBackupSource(source?: BackupSource | null): BackupSource {
  if (source === "timer" || source === "manual" || source === "prerestore") {
    return source;
  }
  return "manual";
}

export function inferBackupSourceFromFilename(filename: string): BackupSource | null {
  const match = String(filename || "").match(/_(timer|manual|prerestore)_/);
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
  return lower.endsWith(".zip") || lower.endsWith(".zip.enc") || lower.endsWith(".zip.cdbk") || lower.endsWith(".enc.cdbk");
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
  backup_source?: BackupSource | null;
  created_at: string;
  database_summary?: DatabaseBackupSummary | null;
  files: BackupManifestFile[];
  signature?: BackupManifestSignature;
};

const KEY_ARCHIVE_MAGIC = Buffer.from("CDBKKEY1", "ascii");
const KEY_FORMAT_VERSION = 1;
const KEY_CIPHER_AES_256_GCM = 1;
const KEY_ALG_RSA_OAEP_SHA256 = 1;
const KEY_HEADER_FIXED_LENGTH = 28;
const KEY_IV_LENGTH = 12;
const KEY_TAG_LENGTH = 16;
const KEY_MAX_WRAPPED_KEY_LENGTH = 16 * 1024;
const KEY_MIN_RSA_MODULUS_LENGTH = 2048;
const KEY_MAX_RSA_MODULUS_LENGTH = 8192;
const KEY_MAX_OVERHEAD_BYTES = KEY_HEADER_FIXED_LENGTH + KEY_MAX_WRAPPED_KEY_LENGTH + KEY_TAG_LENGTH;

type ParsedKeyArchiveHeader = {
  wrappedKeyLength: number;
  iv: Buffer;
  headerLength: number;
  cipherEnd: number;
};

function buildKeyArchiveHeader(wrappedKeyLength: number, iv: Buffer) {
  const header = Buffer.alloc(KEY_HEADER_FIXED_LENGTH);
  KEY_ARCHIVE_MAGIC.copy(header, 0);
  header.writeUInt8(KEY_FORMAT_VERSION, 8);
  header.writeUInt8(KEY_CIPHER_AES_256_GCM, 9);
  header.writeUInt8(KEY_ALG_RSA_OAEP_SHA256, 10);
  header.writeUInt8(0, 11);
  header.writeUInt32BE(wrappedKeyLength, 12);
  iv.copy(header, 16);
  return header;
}

function parseKeyArchiveHeader(header: Buffer, fileSize: number): ParsedKeyArchiveHeader {
  if (!header.subarray(0, KEY_ARCHIVE_MAGIC.length).equals(KEY_ARCHIVE_MAGIC)) {
    throw new Error("加密备份文件格式无效");
  }
  if (header.readUInt8(8) !== KEY_FORMAT_VERSION || header.readUInt8(9) !== KEY_CIPHER_AES_256_GCM || header.readUInt8(10) !== KEY_ALG_RSA_OAEP_SHA256) {
    throw new Error("不支持的加密备份文件版本或算法");
  }
  if (header.readUInt8(11) !== 0) {
    throw new Error("加密备份文件保留字段无效");
  }
  const wrappedKeyLength = header.readUInt32BE(12);
  if (wrappedKeyLength <= 0 || wrappedKeyLength > KEY_MAX_WRAPPED_KEY_LENGTH) {
    throw new Error("加密备份文件密钥头长度无效");
  }
  const headerLength = KEY_HEADER_FIXED_LENGTH + wrappedKeyLength;
  if (fileSize < headerLength + KEY_TAG_LENGTH) {
    throw new Error("加密备份文件不完整或已损坏");
  }
  return {
    wrappedKeyLength,
    iv: Buffer.from(header.subarray(16, 16 + KEY_IV_LENGTH)),
    headerLength,
    cipherEnd: fileSize - KEY_TAG_LENGTH,
  };
}

function normalizePemInput(value: string, label: string) {
  const trimmed = String(value || "").trim();
  if (!trimmed) {
    throw new Error(`${label}不能为空`);
  }
  return trimmed;
}

export function loadBackupPublicKey(publicKey: string): crypto.KeyObject {
  const pem = normalizePemInput(publicKey, "RSA公钥");
  if (pem.includes("PRIVATE KEY")) {
    throw new Error("只能提供公钥，不能使用私钥作为公钥");
  }
  let key: crypto.KeyObject;
  try {
    if (pem.includes("-----BEGIN CERTIFICATE-----")) {
      key = new crypto.X509Certificate(pem).publicKey;
    } else {
      key = crypto.createPublicKey(pem);
    }
  } catch (e) {
    throw new Error("RSA公钥格式无效，请提供PEM格式RSA公钥或证书");
  }
  if (key.asymmetricKeyType !== "rsa") {
    throw new Error("备份加密公钥仅支持RSA");
  }
  const modulusLength = Number(key.asymmetricKeyDetails?.modulusLength || 0);
  if (modulusLength < KEY_MIN_RSA_MODULUS_LENGTH) {
    throw new Error(`RSA公钥长度不足：至少需要${KEY_MIN_RSA_MODULUS_LENGTH}位`);
  }
  if (modulusLength > KEY_MAX_RSA_MODULUS_LENGTH) {
    throw new Error(`RSA公钥长度超过限制：不能超过${KEY_MAX_RSA_MODULUS_LENGTH}位`);
  }
  return key;
}

export function loadBackupPrivateKey(privateKey: string, passphrase?: string): crypto.KeyObject {
  const pem = normalizePemInput(privateKey, "RSA私钥");
  if (pem.includes("PUBLIC KEY")) {
    throw new Error("只能提供私钥，不能使用公钥作为私钥");
  }
  let key: crypto.KeyObject;
  try {
    key = crypto.createPrivateKey({ key: pem, passphrase });
  } catch (e) {
    throw new Error("RSA私钥格式无效、口令错误或私钥文件无法读取");
  }
  if (key.asymmetricKeyType !== "rsa") {
    throw new Error("备份解密私钥仅支持RSA");
  }
  const modulusLength = Number(key.asymmetricKeyDetails?.modulusLength || 0);
  if (modulusLength < KEY_MIN_RSA_MODULUS_LENGTH) {
    throw new Error(`RSA私钥长度不足：至少需要${KEY_MIN_RSA_MODULUS_LENGTH}位`);
  }
  if (modulusLength > KEY_MAX_RSA_MODULUS_LENGTH) {
    throw new Error(`RSA私钥长度超过限制：不能超过${KEY_MAX_RSA_MODULUS_LENGTH}位`);
  }
  return key;
}

async function writeAll(handle: fs.promises.FileHandle, buffer: Buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const result = await handle.write(buffer, offset, buffer.length - offset, null);
    if (result.bytesWritten <= 0) {
      throw new Error("写入备份文件失败");
    }
    offset += result.bytesWritten;
  }
}

export async function encryptBackupFile(opts: {
  inputPath: string;
  outputPath: string;
  publicKey: string;
  limits?: Partial<BackupZipLimits>;
}): Promise<{ size: number; sha256: string }> {
  const limits = resolveBackupZipLimits(opts.limits);
  const inputStat = await fs.promises.stat(opts.inputPath);
  if (!inputStat.isFile()) {
    throw new Error("待加密备份文件不存在或不是普通文件");
  }
  if (inputStat.size > limits.maxArchiveBytes) {
    throw new Error(`备份文件大小超过限制（${inputStat.size} > ${limits.maxArchiveBytes} 字节）`);
  }
  const publicKey = loadBackupPublicKey(opts.publicKey);
  const aesKey = crypto.randomBytes(32);
  const iv = crypto.randomBytes(KEY_IV_LENGTH);
  let wrappedKey: Buffer;
  try {
    wrappedKey = crypto.publicEncrypt(
      { key: publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
      aesKey
    );
  } catch (e) {
    throw new Error("RSA公钥加密失败，请检查公钥是否正确");
  }
  if (wrappedKey.length <= 0 || wrappedKey.length > KEY_MAX_WRAPPED_KEY_LENGTH) {
    throw new Error("RSA公钥加密结果长度无效");
  }
  // 密钥加密文件布局：固定头 + RSA包装密钥 + AES-GCM密文 + 16字节认证标签
  const header = buildKeyArchiveHeader(wrappedKey.length, iv);

  const outputHandle = await fs.promises.open(opts.outputPath, "wx", 0o600);
  try {
    await writeAll(outputHandle, header);
    await writeAll(outputHandle, wrappedKey);
    const cipher = crypto.createCipheriv("aes-256-gcm", aesKey, iv, { authTagLength: KEY_TAG_LENGTH });
    cipher.setAAD(Buffer.concat([header, wrappedKey]));
    const source = fs.createReadStream(opts.inputPath);
    for await (const chunk of source) {
      const encrypted = cipher.update(chunk as Buffer);
      if (encrypted.length > 0) {
        await writeAll(outputHandle, encrypted);
      }
    }
    const finalBlock = cipher.final();
    if (finalBlock.length > 0) {
      await writeAll(outputHandle, finalBlock);
    }
    await writeAll(outputHandle, cipher.getAuthTag());
    await outputHandle.chmod(0o600);
    await outputHandle.close();
  } catch (e) {
    await outputHandle.close().catch(() => undefined);
    await fs.promises.rm(opts.outputPath, { force: true }).catch(() => undefined);
    throw e;
  }
  return await hashFile(opts.outputPath);
}

async function readExact(handle: fs.promises.FileHandle, length: number, position: number) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const result = await handle.read(buffer, offset, length - offset, position + offset);
    if (result.bytesRead <= 0) {
      throw new Error("备份文件不完整或已损坏");
    }
    offset += result.bytesRead;
  }
  return buffer;
}

export async function decryptBackupFile(opts: {
  inputPath: string;
  outputPath: string;
  privateKey: string;
  passphrase?: string;
  limits?: Partial<BackupZipLimits>;
}): Promise<void> {
  const limits = resolveBackupZipLimits(opts.limits);
  const maxEncryptedBytes = limits.maxArchiveBytes + KEY_MAX_OVERHEAD_BYTES;
  const maxDecryptedBytes = limits.maxArchiveBytes;
  const privateKey = loadBackupPrivateKey(opts.privateKey, opts.passphrase);
  const handle = await fs.promises.open(opts.inputPath, "r");
  let headerLen = 0;
  let wrappedKey: Buffer;
  let iv: Buffer;
  let authTag: Buffer;
  let headerAad: Buffer;
  let cipherEnd = 0;
  try {
    const stat = await handle.stat();
    if (stat.size > maxEncryptedBytes) {
      throw new Error(`加密备份文件大小超过限制（${stat.size} > ${maxEncryptedBytes} 字节）`);
    }
    if (stat.size < KEY_HEADER_FIXED_LENGTH + KEY_TAG_LENGTH) {
      throw new Error("加密备份文件不完整或已损坏");
    }
    const fixedHeader = await readExact(handle, KEY_HEADER_FIXED_LENGTH, 0);
    const headerInfo = parseKeyArchiveHeader(fixedHeader, stat.size);
    const modulusLength = Number(privateKey.asymmetricKeyDetails?.modulusLength || 0);
    const expectedWrappedKeyLength = Math.ceil(modulusLength / 8);
    if (headerInfo.wrappedKeyLength !== expectedWrappedKeyLength) {
      throw new Error("加密备份文件密钥长度与私钥不匹配");
    }
    headerLen = headerInfo.headerLength;
    iv = headerInfo.iv;
    wrappedKey = await readExact(handle, headerInfo.wrappedKeyLength, KEY_HEADER_FIXED_LENGTH);
    headerAad = Buffer.concat([fixedHeader, wrappedKey]);
    cipherEnd = headerInfo.cipherEnd;
    authTag = await readExact(handle, KEY_TAG_LENGTH, cipherEnd);
    const decryptedBytes = cipherEnd - headerLen;
    if (decryptedBytes > maxDecryptedBytes) {
      throw new Error(`解密后的备份文件大小超过限制（${decryptedBytes} > ${maxDecryptedBytes} 字节）`);
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
  let aesKey: Buffer;
  try {
    aesKey = crypto.privateDecrypt(
      { key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
      wrappedKey
    );
  } catch (e) {
    throw new Error("备份文件解密失败：私钥不匹配或口令错误");
  }
  if (aesKey.length !== 32) {
    throw new Error("备份文件解密失败：密钥长度无效");
  }
  const outputHandle = await fs.promises.open(opts.outputPath, "wx", 0o600);
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", aesKey, iv, { authTagLength: KEY_TAG_LENGTH });
    decipher.setAAD(headerAad);
    decipher.setAuthTag(authTag);
    let writtenBytes = 0;
    if (cipherEnd > headerLen) {
      const source = fs.createReadStream(opts.inputPath, { start: headerLen, end: cipherEnd - 1 });
      for await (const chunk of source) {
        const decrypted = decipher.update(chunk as Buffer);
        writtenBytes += decrypted.length;
        if (writtenBytes > maxDecryptedBytes) {
          throw new Error(`解密后的备份文件大小超过限制（> ${maxDecryptedBytes} 字节）`);
        }
        if (decrypted.length > 0) {
          await writeAll(outputHandle, decrypted);
        }
      }
    }
    const finalBlock = decipher.final();
    writtenBytes += finalBlock.length;
    if (writtenBytes > maxDecryptedBytes) {
      throw new Error(`解密后的备份文件大小超过限制（> ${maxDecryptedBytes} 字节）`);
    }
    if (finalBlock.length > 0) {
      await writeAll(outputHandle, finalBlock);
    }
    await outputHandle.chmod(0o600);
    await outputHandle.close();
  } catch (e) {
    await outputHandle.close().catch(() => undefined);
    await fs.promises.rm(opts.outputPath, { force: true }).catch(() => undefined);
    throw new Error("备份文件解密失败：私钥不匹配、口令错误或文件已损坏");
  }
}

export async function inspectBackupZipEncryption(zipPath: string, opts: { limits?: Partial<BackupZipLimits> } = {}): Promise<"plain" | "password"> {
  const limits = resolveBackupZipLimits(opts.limits);
  const opened = await openZip(zipPath, limits);
  try {
    const fileEntries = validateZipEntries(opened.entries, limits);
    const encrypted = fileEntries.length > 0 && fileEntries.every(entry => entry.encrypted);
    return encrypted ? "password" : "plain";
  } finally {
    await opened.close();
  }
}

export async function detectBackupEncryption(filePath: string): Promise<BackupEncryptionInfo> {
  try {
    if (await isBackupEnvelope(filePath)) {
      try {
        const info = await inspectBackupEnvelope(filePath);
        return info.encryptionMode;
      } catch (e) {
        return "unknown";
      }
    }
    const handle = await fs.promises.open(filePath, "r");
    try {
      const magic = Buffer.alloc(KEY_ARCHIVE_MAGIC.length);
      const result = await handle.read(magic, 0, magic.length, 0);
      if (result.bytesRead === magic.length && magic.equals(KEY_ARCHIVE_MAGIC)) {
        return "key";
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
    const zipEncryption = await inspectBackupZipEncryption(filePath);
    return zipEncryption === "password" ? "password" : "none";
  } catch (e) {
    return "unknown";
  }
}

type UploadFileEntry = {
  fullPath: string;
  manifestName: string;
  relativePath: string;
};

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
  databaseSummary?: DatabaseBackupSummary | null;
  certdVersion?: string;
  backupSource?: BackupSource | null;
  zipPassword?: string;
  signingKey?: BackupSigningKey;
  signManifest?: BackupManifestSigner;
  logger: ILogger;
  snapshotDir: string;
}): Promise<{ manifest: BackupManifest; zipSize: number; zipSha256: string }> {
  const { dumpPath, dumpFilename, dbType, outputZipPath, uploadDir, withUpload, databaseSummary, certdVersion, backupSource, signingKey, signManifest, logger, snapshotDir } = opts;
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

  const zipEntries: Array<{ name: string; sourcePath?: string; content?: Buffer; size: number }> = [{ name: dumpFilename, sourcePath: dumpSnapshotPath, size: dumpHash.size }];
  const uploadDirExists = Boolean(withUpload && uploadDir && fs.existsSync(uploadDir));
  const uploadFolderName = "upload";
  if (uploadDirExists) {
    const entries = await collectUploadFiles(uploadDir as string, uploadFolderName, logger);
    let index = 0;
    for (const entry of entries) {
      const manifestName = normalizeZipEntryName(entry.manifestName);
      const snapshotPath = path.join(snapshotDir, `upload_${index}`);
      const fileHash = await snapshotFileWithHash(entry.fullPath, snapshotPath);
      zipEntries.push({ name: manifestName, sourcePath: snapshotPath, size: fileHash.size });
      index++;
    }
  }

  const manifest: BackupManifest = {
    format_version: 1,
    database_type: dbType,
    ...(certdVersion ? { certd_version: certdVersion } : {}),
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
  const zipPassword = String(opts.zipPassword || "");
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
  //@ts-ignore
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

  const verifiedManifest = await verifyBackupZip(outputZipPath, { password: zipPassword || undefined });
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
  databaseSummary?: DatabaseBackupSummary | null;
  certdVersion?: string;
  backupSource?: BackupSource | null;
  zipPassword?: string;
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

export type BackupZipLimits = {
  maxEntries: number;
  maxCentralDirectoryBytes: number;
  maxEntryUncompressedBytes: number;
  maxTotalUncompressedBytes: number;
  maxCompressionRatio: number;
  timeoutMs: number;
  maxArchiveBytes: number;
};

function readEnvInt(name: string, fallback: number) {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.trunc(value);
}

export function resolveBackupZipLimits(overrides?: Partial<BackupZipLimits>): BackupZipLimits {
  const defaults: BackupZipLimits = {
    maxEntries: readEnvInt("CERTD_BACKUP_ZIP_MAX_ENTRIES", 5000),
    maxCentralDirectoryBytes: readEnvInt("CERTD_BACKUP_ZIP_MAX_CENTRAL_DIR_BYTES", 64 * 1024 * 1024),
    maxEntryUncompressedBytes: readEnvInt("CERTD_BACKUP_ZIP_MAX_ENTRY_BYTES", 16 * 1024 * 1024 * 1024),
    maxTotalUncompressedBytes: readEnvInt("CERTD_BACKUP_ZIP_MAX_TOTAL_BYTES", 32 * 1024 * 1024 * 1024),
    maxCompressionRatio: readEnvInt("CERTD_BACKUP_ZIP_MAX_RATIO", 500),
    timeoutMs: readEnvInt("CERTD_BACKUP_ZIP_TIMEOUT_MS", 30 * 60 * 1000),
    maxArchiveBytes: readEnvInt("CERTD_BACKUP_ZIP_MAX_ARCHIVE_BYTES", 64 * 1024 * 1024 * 1024),
  };
  return { ...defaults, ...(overrides || {}) };
}

class FileHandleReader extends Reader<fs.promises.FileHandle> {
  private handle: fs.promises.FileHandle;
  private queue: Promise<unknown> = Promise.resolve();
  declare size: number;

  constructor(handle: fs.promises.FileHandle, size: number) {
    super(handle);
    this.handle = handle;
    this.size = size;
  }
  readUint8Array(index: number, length: number): Promise<Uint8Array> {
    const result = this.queue.then(async () => {
      if (index < 0 || index >= this.size || length <= 0) {
        return new Uint8Array(0);
      }
      const readLength = Math.min(length, this.size - index);
      const buffer = new Uint8Array(readLength);
      let bytesRead = 0;
      while (bytesRead < readLength) {
        const result = await this.handle.read(buffer, bytesRead, readLength - bytesRead, index + bytesRead);
        if (result.bytesRead <= 0) {
          break;
        }
        bytesRead += result.bytesRead;
      }
      if (bytesRead === readLength) {
        return buffer;
      }
      return buffer.subarray(0, bytesRead);
    });
    this.queue = result.catch(() => undefined);
    return result;
  }
}

type OpenedZip = {
  reader: ZipReader<unknown>;
  entries: Entry[];
  handle: fs.promises.FileHandle;
  close: () => Promise<void>;
};

async function readTail(handle: fs.promises.FileHandle, fileSize: number) {
  const tailSize = Math.min(fileSize, 22 + 65535);
  const tail = Buffer.alloc(tailSize);
  let offset = 0;
  while (offset < tailSize) {
    const result = await handle.read(tail, offset, tailSize - offset, fileSize - tailSize + offset);
    if (result.bytesRead <= 0) {
      throw new Error("备份ZIP文件损坏：读取目录结束记录失败");
    }
    offset += result.bytesRead;
  }
  return tail;
}

async function assertArchiveLimits(handle: fs.promises.FileHandle, fileSize: number, limits: BackupZipLimits) {
  if (fileSize > limits.maxArchiveBytes) {
    throw new Error(`备份ZIP文件大小超过限制（${fileSize} > ${limits.maxArchiveBytes} 字节）`);
  }
  if (fileSize < 22) {
    return;
  }
  const tail = await readTail(handle, fileSize);
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) !== 0x06054b50) {
      continue;
    }
    const commentLength = tail.readUInt16LE(i + 20);
    if (i + 22 + commentLength !== tail.length) {
      continue;
    }
    const entryCount = tail.readUInt16LE(i + 10);
    const centralDirSize = tail.readUInt32LE(i + 12);
    if (entryCount !== 0xffff && entryCount > limits.maxEntries) {
      throw new Error(`备份ZIP条目数量超过限制（${entryCount} > ${limits.maxEntries}）`);
    }
    if (centralDirSize !== 0xffffffff && centralDirSize > limits.maxCentralDirectoryBytes) {
      throw new Error(`备份ZIP中央目录过大（${centralDirSize} > ${limits.maxCentralDirectoryBytes} 字节）`);
    }
    return;
  }
}

function translateZipError(error: unknown, entryName?: string): Error {
  const err = error as { message?: string; reason?: string; filename?: string };
  const message = String(err?.message || error || "未知ZIP错误");
  const label = entryName ? `（${entryName}）` : "";
  if (message === "Ambiguous archive") {
    const reason = String(err?.reason || "");
    if (reason === "duplicate filename") {
      return new Error("备份ZIP包含重复条目，且必须且只能包含一个manifest.json");
    }
    if (reason === "mismatched local file header (filename)") {
      return new Error(`备份ZIP本地文件头文件名与中央目录不一致${label}`);
    }
    if (reason === "mismatched local file header (general purpose bit flag)") {
      return new Error(`备份ZIP本地文件头标志位与中央目录不一致${label}`);
    }
    if (reason === "mismatched local file header (compression method)") {
      return new Error(`备份ZIP本地文件头压缩方式与中央目录不一致${label}`);
    }
    if (reason === "mismatched local file header (crc32 or sizes)") {
      return new Error(`备份ZIP本地文件头或Data Descriptor与中央目录的CRC或文件大小不一致${label}`);
    }
    if (reason.includes("central directory") || reason.includes("end of central directory")) {
      return new Error(`备份ZIP中央目录与目录结束记录重叠或结构不一致（${reason}）${label}`);
    }
    return new Error(`备份ZIP归档结构存在歧义（${reason || "unknown"}）${label}`);
  }
  if (message === "Unsafe filename") {
    return new Error(`不安全的ZIP条目路径：${err?.filename || ""}${label}`);
  }
  if (message === "Invalid password") {
    return new Error(`备份ZIP密码错误或认证失败${label}`);
  }
  if (message === "Invalid authentication code") {
    return new Error(`备份ZIP认证码校验失败：密码错误或文件已篡改${label}`);
  }
  if (message === "File contains encrypted entry") {
    return new Error("备份ZIP已使用密码加密，请提供ZIP密码");
  }
  if (message === "Encryption method not supported" || message === "Compression method not supported") {
    return new Error(`备份ZIP使用了不支持的加密或压缩格式${label}：${message}`);
  }
  if (message === "Invalid CRC32") {
    return new Error(`备份ZIP条目CRC校验失败${label}`);
  }
  if (message === "Invalid uncompressed size") {
    return new Error(`备份ZIP条目大小校验失败${label}`);
  }
  if (message === "Overlapping entry found") {
    return new Error(`备份ZIP条目数据区重叠${label}`);
  }
  if (message === "Entry data out of bounds") {
    return new Error(`备份ZIP本地文件数据区侵入中央目录区域或数据越界${label}`);
  }
  if (message === "Local file header not found") {
    return new Error(`备份ZIP本地文件头侵入中央目录区域或本地文件头无效${label}`);
  }
  if (message === "Invalid compressed data" || message === "File format is not recognized" || message === "End of central directory not found" || message === "Central directory header not found") {
    return new Error(`备份ZIP文件损坏：${message}${label}`);
  }
  if (error instanceof Error) {
    if (message.startsWith("备份ZIP") || message.startsWith("不安全的ZIP") || message.startsWith("不支持")) {
      return error;
    }
    return new Error(`备份ZIP校验失败${label}：${message}`);
  }
  return new Error(`备份ZIP校验失败${label}：${String(error)}`);
}

async function openZip(zipPath: string, limits: BackupZipLimits): Promise<OpenedZip> {
  const handle = await fs.promises.open(zipPath, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error("备份ZIP路径不是普通文件");
    }
    await assertArchiveLimits(handle, stat.size, limits);
    const fileReader = new FileHandleReader(handle, stat.size);
    const reader = new ZipReader(fileReader, {
      useWebWorkers: false,
      strictness: "strict",
      checkAmbiguity: true,
      filenameValidation: "strict",
      maxAppendedDataSize: 0,
    });
    let entries: Entry[];
    try {
      entries = await reader.getEntries();
    } catch (e) {
      await reader.close().catch(() => undefined);
      throw translateZipError(e);
    }
    let closed = false;
    return {
      reader,
      entries,
      handle,
      close: async () => {
        if (closed) {
          return;
        }
        closed = true;
        await reader.close().catch(() => undefined);
        await handle.close().catch(() => undefined);
      },
    };
  } catch (e) {
    await handle.close().catch(() => undefined);
    throw translateZipError(e);
  }
}

function validateZipEntries(entries: Entry[], limits: BackupZipLimits): FileEntry[] {
  if (entries.length > limits.maxEntries) {
    throw new Error(`备份ZIP条目数量超过限制（${entries.length} > ${limits.maxEntries}）`);
  }
  for (const entry of entries) {
    normalizeZipEntryName(entry.filename, { allowDirectory: entry.directory });
    if (entry.symlink) {
      throw new Error(`不安全的ZIP条目路径：不允许符号链接（${entry.filename}）`);
    }
  }
  const fileEntries = entries.filter(entry => !entry.directory) as FileEntry[];
  if (fileEntries.length > limits.maxEntries) {
    throw new Error(`备份ZIP条目数量超过限制（${fileEntries.length} > ${limits.maxEntries}）`);
  }
  let encryptedCount = 0;
  for (const entry of fileEntries) {
    validateSupportedEncryption(entry);
    if (entry.encrypted) {
      encryptedCount++;
    }
  }
  if (encryptedCount > 0 && encryptedCount !== fileEntries.length) {
    throw new Error("备份ZIP包含混合加密条目，已拒绝：必须全部加密或全部未加密");
  }
  return fileEntries;
}

function validateSupportedEncryption(entry: FileEntry) {
  if (!entry.encrypted) {
    return;
  }
  if (entry.zipCrypto || !entry.extraFieldAES) {
    throw new Error(`备份ZIP使用了不支持的加密格式（${entry.filename}）`);
  }
  const aes = entry.extraFieldAES;
  const vendor = Buffer.from(aes.data.subarray(2, 4)).toString("ascii");
  if (aes.vendorVersion !== 2 || aes.strength !== 3 || vendor !== "AE") {
    throw new Error(`备份ZIP本地文件头与中央目录的AES加密扩展信息不一致或加密参数无效（仅支持WinZip AES-256 AE-2）：${entry.filename}`);
  }
}

function assertEntryWithinLimits(entry: FileEntry, limits: BackupZipLimits) {
  if (entry.uncompressedSize > limits.maxEntryUncompressedBytes) {
    throw new Error(`备份ZIP条目解压后大小超过限制（${entry.filename}）`);
  }
  if (entry.compressedSize > 0 && entry.uncompressedSize > Math.max(entry.compressedSize, 1024) * limits.maxCompressionRatio) {
    throw new Error(`备份ZIP条目压缩比异常（${entry.filename}）`);
  }
}

async function processEntry(
  entry: FileEntry,
  opts: { password?: string; maxBytes?: number; outputPath?: string; limits: BackupZipLimits; deadline: number }
): Promise<{ size: number; sha256: string; data?: Buffer }> {
  const { limits, deadline } = opts;
  assertEntryWithinLimits(entry, limits);
  if (entry.encrypted && !opts.password) {
    throw new Error("备份ZIP已使用密码加密，请提供ZIP密码");
  }
  if (Date.now() > deadline) {
    throw new Error(`备份ZIP处理超时（${entry.filename}）`);
  }
  let outputHandle: fs.promises.FileHandle | undefined;
  if (opts.outputPath) {
    outputHandle = await fs.promises.open(opts.outputPath, "wx", 0o600);
  }
  const hash = crypto.createHash("sha256");
  const collected: Buffer[] = [];
  let size = 0;
  const sink = new WritableStream<Uint8Array>({
    async write(chunk) {
      if (Date.now() > deadline) {
        throw new Error(`备份ZIP处理超时（${entry.filename}）`);
      }
      const buffer = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      size += buffer.length;
      if (size > limits.maxEntryUncompressedBytes) {
        throw new Error(`备份ZIP条目解压后大小超过限制（${entry.filename}）`);
      }
      if (entry.compressedSize > 0 && size > Math.max(entry.compressedSize, 1024) * limits.maxCompressionRatio) {
        throw new Error(`备份ZIP条目压缩比异常（${entry.filename}）`);
      }
      hash.update(buffer);
      if (opts.maxBytes !== undefined) {
        if (size > opts.maxBytes) {
          throw new Error(`备份ZIP条目过大（${entry.filename}）`);
        }
        collected.push(buffer);
      }
      if (outputHandle) {
        await writeAll(outputHandle, buffer);
      }
    },
  });
  try {
    await entry.getData(sink, {
      password: opts.password,
      useWebWorkers: false,
      strictness: "strict",
      checkAmbiguity: true,
      checkLocalDirectory: true,
      checkLocalFilename: true,
      checkCrc32: true,
      checkAuthenticationCode: true,
      checkOverlappingEntry: true,
    });
    if (size !== entry.uncompressedSize) {
      throw new Error(`备份ZIP条目大小校验失败（${entry.filename}）`);
    }
    return {
      size,
      sha256: hash.digest("hex"),
      data: opts.maxBytes !== undefined ? Buffer.concat(collected) : undefined,
    };
  } catch (e) {
    if (outputHandle) {
      await fs.promises.rm(opts.outputPath as string, { force: true }).catch(() => undefined);
    }
    throw translateZipError(e, entry.filename);
  } finally {
    if (outputHandle) {
      await outputHandle.close().catch(() => undefined);
    }
  }
}

async function checkMetadataAndOverlaps(entries: FileEntry[], opts: { password?: string; skipEntry?: FileEntry; deadline: number }) {
  for (const entry of entries) {
    if (entry === opts.skipEntry) {
      continue;
    }
    if (Date.now() > opts.deadline) {
      throw new Error(`备份ZIP处理超时（${entry.filename}）`);
    }
    try {
      await entry.getData(new WritableStream<Uint8Array>(), {
        password: opts.password || "metadata-only",
        useWebWorkers: false,
        strictness: "strict",
        checkAmbiguity: true,
        checkLocalDirectory: true,
        checkLocalFilename: true,
        checkOverlappingEntryOnly: true,
      });
    } catch (e) {
      throw translateZipError(e, entry.filename);
    }
  }
}

function validateManifestStructure(manifest: any) {
  if (manifest?.format_version !== 1 || !Array.isArray(manifest?.files)) {
    throw new Error("备份ZIP中的manifest.json版本或结构无效");
  }
  for (const file of manifest.files) {
    if (!file || typeof file.name !== "string" || file.name === "manifest.json" || file.name.length === 0) {
      throw new Error("备份ZIP中的manifest.json文件列表无效");
    }
    normalizeZipEntryName(file.name);
  }
}

function isUploadArchiveEntryName(name: string) {
  return /^upload(?:-\d{8})?\//.test(name);
}

export async function listBackupZipEntries(
  zipPath: string,
  opts: { limits?: Partial<BackupZipLimits> } = {}
): Promise<Array<{ name: string; size: number }>> {
  const limits = resolveBackupZipLimits(opts.limits);
  const opened = await openZip(zipPath, limits);
  try {
    return validateZipEntries(opened.entries, limits).map(entry => ({
      name: entry.filename,
      size: entry.uncompressedSize,
    }));
  } finally {
    await opened.close();
  }
}

export async function readBackupArchiveManifest(
  filePath: string,
  opts: { password?: string; privateKey?: string; privateKeyPassphrase?: string; limits?: Partial<BackupZipLimits>; timeoutMs?: number } = {}
): Promise<any> {
  if (await isBackupEnvelope(filePath)) {
    return await withTempDir("certd_backup_envelope_", async tempDir => {
      const payloadPath = path.join(tempDir, "payload.backup");
      const verified = await verifyBackupEnvelope(filePath, { extractToPath: payloadPath });
      if (!verified.valid) {
        throw new Error(verified.reason || "备份Envelope签名校验失败");
      }
      return await readBackupArchiveManifest(payloadPath, opts);
    });
  }
  const encryption = await detectBackupEncryption(filePath);
  if (encryption === "unknown") {
    throw new Error("备份文件格式无效或不是支持的备份归档");
  }
  if (encryption === "none") {
    return await readBackupZipManifest(filePath, { limits: opts.limits, timeoutMs: opts.timeoutMs });
  }
  if (encryption === "password") {
    if (!opts.password) {
      throw new Error("备份ZIP已使用密码加密，请提供ZIP密码");
    }
    return await readBackupZipManifest(filePath, { password: opts.password, limits: opts.limits, timeoutMs: opts.timeoutMs });
  }
  if (!opts.privateKey) {
    throw new Error("备份文件已使用RSA公钥加密，请提供对应私钥");
  }
  return await withTempDir("certd_backup_decrypt_", async tempDir => {
    const zipPath = path.join(tempDir, "decrypted_backup.zip");
    await decryptBackupFile({
      inputPath: filePath,
      outputPath: zipPath,
      privateKey: opts.privateKey as string,
      passphrase: opts.privateKeyPassphrase,
    });
    return await readBackupZipManifest(zipPath, { limits: opts.limits, timeoutMs: opts.timeoutMs });
  });
}

export async function readBackupZipManifest(
  zipPath: string,
  opts: { password?: string; limits?: Partial<BackupZipLimits>; timeoutMs?: number } = {}
): Promise<any> {
  const limits = resolveBackupZipLimits(opts.limits);
  const deadline = Date.now() + (opts.timeoutMs ?? limits.timeoutMs);
  const opened = await openZip(zipPath, limits);
  try {
    const fileEntries = validateZipEntries(opened.entries, limits);
    const manifests = fileEntries.filter(entry => entry.filename === "manifest.json");
    if (manifests.length !== 1) {
      throw new Error("备份ZIP必须且只能包含一个manifest.json");
    }
    const manifestResult = await processEntry(manifests[0], { password: opts.password, maxBytes: 1024 * 1024, limits, deadline });
    let manifest: any;
    try {
      manifest = JSON.parse((manifestResult.data as Buffer).toString("utf8"));
    } catch (e) {
      throw new Error("备份ZIP中的manifest.json格式损坏");
    }
    validateManifestStructure(manifest);
    await checkMetadataAndOverlaps(fileEntries, { password: opts.password, skipEntry: manifests[0], deadline });
    return manifest;
  } finally {
    await opened.close();
  }
}

export async function verifyBackupZip(
  zipPath: string,
  opts: { password?: string; limits?: Partial<BackupZipLimits>; timeoutMs?: number } = {}
): Promise<BackupManifest> {
  const limits = resolveBackupZipLimits(opts.limits);
  const deadline = Date.now() + (opts.timeoutMs ?? limits.timeoutMs);
  const opened = await openZip(zipPath, limits);
  try {
    const fileEntries = validateZipEntries(opened.entries, limits);
    const manifests = fileEntries.filter(entry => entry.filename === "manifest.json");
    if (manifests.length !== 1) {
      throw new Error("备份ZIP必须且只能包含一个manifest.json");
    }
    const manifestEntry = manifests[0];
    const manifestResult = await processEntry(manifestEntry, { password: opts.password, maxBytes: 1024 * 1024, limits, deadline });
    let manifest: any;
    try {
      manifest = JSON.parse((manifestResult.data as Buffer).toString("utf8"));
    } catch (e) {
      throw new Error("备份ZIP中的manifest.json格式损坏");
    }
    validateManifestStructure(manifest);
    const expectedFiles = new Map<string, { name: string; size: number; sha256: string }>();
    for (const file of manifest.files) {
      if (expectedFiles.has(file.name)) {
        throw new Error("备份ZIP中的manifest.json文件列表无效");
      }
      expectedFiles.set(file.name, file);
    }
    let totalUncompressedBytes = manifestResult.size;
    for (const entry of fileEntries) {
      if (entry === manifestEntry) {
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error("备份ZIP校验超时");
      }
      const expected = expectedFiles.get(entry.filename);
      const isUnlistedUpload = !expected && isUploadArchiveEntryName(entry.filename);
      if (!expected && !isUnlistedUpload) {
        throw new Error(`备份ZIP包含manifest中未记录的文件：${entry.filename}`);
      }
      const verified = await processEntry(entry, { password: opts.password, limits, deadline });
      if (expected && (verified.size !== expected.size || verified.sha256 !== expected.sha256)) {
        throw new Error(`备份ZIP条目与manifest校验不一致：${entry.filename}`);
      }
      totalUncompressedBytes += verified.size;
      if (totalUncompressedBytes > limits.maxTotalUncompressedBytes) {
        throw new Error(`备份ZIP解压总大小超过限制（${totalUncompressedBytes} > ${limits.maxTotalUncompressedBytes} 字节）`);
      }
      if (expected) {
        expectedFiles.delete(entry.filename);
      }
    }
    if (expectedFiles.size > 0) {
      throw new Error(`备份ZIP缺少manifest中记录的文件：${Array.from(expectedFiles.keys()).join(", ")}`);
    }
    return manifest;
  } finally {
    await opened.close();
  }
}

export async function assertBackupZipManifestEntry(zipPath: string, opts: { limits?: Partial<BackupZipLimits> } = {}): Promise<void> {
  const limits = resolveBackupZipLimits(opts.limits);
  const opened = await openZip(zipPath, limits);
  try {
    const fileEntries = validateZipEntries(opened.entries, limits);
    const manifests = fileEntries.filter(entry => entry.filename === "manifest.json");
    if (manifests.length !== 1) {
      throw new Error("备份ZIP必须且只能包含一个manifest.json");
    }
  } finally {
    await opened.close();
  }
}

export async function assertBackupArchiveEntry(filePath: string): Promise<void> {
  if (await isBackupEnvelope(filePath)) {
    try {
      await inspectBackupEnvelope(filePath);
    } catch (e) {
      throw new Error("目标文件不是有效的备份文件");
    }
    return;
  }
  const encryption = await detectBackupEncryption(filePath);
  if (encryption === "unknown") {
    throw new Error("目标文件不是有效的备份文件");
  }
  if (encryption === "key") {
    const handle = await fs.promises.open(filePath, "r");
    try {
      const stat = await handle.stat();
      if (stat.size < KEY_HEADER_FIXED_LENGTH + KEY_TAG_LENGTH) {
        throw new Error("目标文件不是有效的加密备份文件");
      }
      const header = await readExact(handle, KEY_HEADER_FIXED_LENGTH, 0);
      try {
        parseKeyArchiveHeader(header, stat.size);
      } catch (e) {
        throw new Error("目标文件不是有效的加密备份文件");
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
    return;
  }
  await assertBackupZipManifestEntry(filePath);
}

export async function extractBackupZipEntryToFile(
  zipPath: string,
  entryName: string,
  outputPath: string,
  opts: { password?: string; limits?: Partial<BackupZipLimits>; timeoutMs?: number } = {}
): Promise<{ size: number; sha256: string }> {
  const normalizedName = normalizeZipEntryName(entryName);
  const limits = resolveBackupZipLimits(opts.limits);
  const deadline = Date.now() + (opts.timeoutMs ?? limits.timeoutMs);
  const opened = await openZip(zipPath, limits);
  try {
    const fileEntries = validateZipEntries(opened.entries, limits);
    const entry = fileEntries.find(item => item.filename === normalizedName);
    if (!entry) {
      throw new Error(`备份ZIP中不存在条目：${entryName}`);
    }
    const result = await processEntry(entry, {
      password: opts.password,
      outputPath,
      limits,
      deadline,
    });
    return {
      size: result.size,
      sha256: result.sha256,
    };
  } finally {
    await opened.close();
  }
}
