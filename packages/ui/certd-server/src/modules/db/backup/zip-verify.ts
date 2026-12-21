import fs from "node:fs";
import crypto from "node:crypto";
import { Reader, ZipReader, type Entry, type FileEntry } from "@zip.js/zip.js";
import { normalizeZipEntryName } from "./zip-path.js";
import type { DatabaseBackupSummary } from "./summary.js";
import type { BackupManifestSignature } from "./archive.js";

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
  if (message === "Invalid CRC32") {
    return new Error(`备份ZIP条目CRC校验失败${label}`);
  }
  if (message === "Invalid uncompressed size") {
    return new Error(`备份ZIP条目大小校验失败${label}`);
  }
  if (message === "File contains encrypted entry") {
    return new Error("备份ZIP已使用密码加密，请提供ZIP密码");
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
  if (message === "Encryption method not supported" || message === "Compression method not supported") {
    return new Error(`备份ZIP使用了不支持的加密或压缩格式${label}：${message}`);
  }
  if (message === "Invalid compressed data" || message === "File format is not recognized" || message === "End of central directory not found" || message === "Central directory header not found") {
    return new Error(`备份ZIP文件损坏：${message}${label}`);
  }
  if (error instanceof Error) {
    if (message.startsWith("备份ZIP") || message.startsWith("不安全的ZIP")) {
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
  for (const entry of fileEntries) {
    validateSupportedEncryption(entry);
  }
  return fileEntries;
}

function assertEntryWithinLimits(entry: FileEntry, limits: BackupZipLimits) {
  if (entry.uncompressedSize > limits.maxEntryUncompressedBytes) {
    throw new Error(`备份ZIP条目解压后大小超过限制（${entry.filename}）`);
  }
  if (entry.compressedSize > 0 && entry.uncompressedSize > Math.max(entry.compressedSize, 1024) * limits.maxCompressionRatio) {
    throw new Error(`备份ZIP条目压缩比异常（${entry.filename}）`);
  }
}

async function writeAll(handle: fs.promises.FileHandle, buffer: Buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const result = await handle.write(buffer, offset, buffer.length - offset, null);
    if (result.bytesWritten <= 0) {
      throw new Error("写入备份ZIP解压文件失败");
    }
    offset += result.bytesWritten;
  }
}

async function processEntry(
  entry: FileEntry,
  opts: {
    password?: string;
    maxBytes?: number;
    outputPath?: string;
    limits: BackupZipLimits;
    deadline: number;
  }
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
    if (outputHandle) {
      await outputHandle.chmod(0o600);
      await outputHandle.close();
      outputHandle = undefined;
    }
    return {
      size,
      sha256: hash.digest("hex"),
      data: opts.maxBytes !== undefined ? Buffer.concat(collected) : undefined,
    };
  } catch (e) {
    if (outputHandle) {
      await outputHandle.close().catch(() => undefined);
      outputHandle = undefined;
    }
    if (opts.outputPath) {
      await fs.promises.rm(opts.outputPath, { force: true }).catch(() => undefined);
    }
    throw translateZipError(e, entry.filename);
  } finally {
    if (outputHandle) {
      await outputHandle.close().catch(() => undefined);
    }
  }
}

async function checkMetadataAndOverlaps(
  entries: FileEntry[],
  opts: { password?: string; skipEntry?: FileEntry; deadline: number }
) {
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

async function readManifestEntry(
  entry: FileEntry,
  limits: BackupZipLimits,
  deadline: number,
  password?: string
) {
  const manifestResult = await processEntry(entry, {
    password,
    maxBytes: 1024 * 1024,
    limits,
    deadline,
  });
  try {
    return JSON.parse((manifestResult.data as Buffer).toString("utf8"));
  } catch (e) {
    throw new Error("备份ZIP中的manifest.json格式损坏");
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
    const manifest = await readManifestEntry(manifests[0], limits, deadline, opts.password);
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
): Promise<{
  format_version: 1;
  database_type: string;
  certd_version?: string;
  certd_commit?: string | null;
  backup_source?: "pipeline" | "manual" | "prerestore" | null;
  created_at: string;
  database_summary?: DatabaseBackupSummary | null;
  files: Array<{ name: string; size: number; sha256: string }>;
  signature?: BackupManifestSignature;
}> {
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
    const manifestResult = await processEntry(manifestEntry, {
      password: opts.password,
      maxBytes: 1024 * 1024,
      limits,
      deadline,
    });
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
      if (!expected) {
        throw new Error(`备份ZIP包含manifest中未记录的文件：${entry.filename}`);
      }
      const verified = await processEntry(entry, { password: opts.password, limits, deadline });
      if (verified.size !== expected.size || verified.sha256 !== expected.sha256) {
        throw new Error(`备份ZIP条目与manifest校验不一致：${entry.filename}`);
      }
      totalUncompressedBytes += verified.size;
      if (totalUncompressedBytes > limits.maxTotalUncompressedBytes) {
        throw new Error(`备份ZIP解压总大小超过限制（${totalUncompressedBytes} > ${limits.maxTotalUncompressedBytes} 字节）`);
      }
      expectedFiles.delete(entry.filename);
    }
    if (expectedFiles.size > 0) {
      throw new Error(`备份ZIP缺少manifest中记录的文件：${Array.from(expectedFiles.keys()).join(", ")}`);
    }
    return manifest;
  } finally {
    await opened.close();
  }
}

export async function extractBackupZipEntry(
  zipPath: string,
  entryName: string,
  opts: { password?: string; limits?: Partial<BackupZipLimits>; timeoutMs?: number } = {}
): Promise<{ size: number; sha256: string; data: Buffer }> {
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
    const maxMemoryBytes = Math.min(limits.maxEntryUncompressedBytes, 256 * 1024 * 1024);
    const result = await processEntry(entry, {
      password: opts.password,
      maxBytes: maxMemoryBytes,
      limits,
      deadline,
    });
    return {
      size: result.size,
      sha256: result.sha256,
      data: result.data as Buffer,
    };
  } finally {
    await opened.close();
  }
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

export async function inspectBackupZipEncryption(zipPath: string, opts: { limits?: Partial<BackupZipLimits> } = {}): Promise<"plain" | "password"> {
  const limits = resolveBackupZipLimits(opts.limits);
  const opened = await openZip(zipPath, limits);
  try {
    const encrypted = opened.entries.some(entry => !entry.directory && entry.encrypted);
    return encrypted ? "password" : "plain";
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
