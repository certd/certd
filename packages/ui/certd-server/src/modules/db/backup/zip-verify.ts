import fs from "node:fs";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Crc32 } from "./crc32.js";
import { deriveWinZipAes256Keys, WinZipAesCtrTransform } from "./winzip-aes.js";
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

type CentralEntry = {
  name: string;
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
  extra: Buffer;
};

async function readExact(handle: fs.promises.FileHandle, buffer: Buffer, length: number, position: number) {
  let offset = 0;
  while (offset < length) {
    const result = await handle.read(buffer, offset, length - offset, position + offset);
    if (result.bytesRead <= 0) {
      throw new Error("备份ZIP文件损坏：读取越界");
    }
    offset += result.bytesRead;
  }
}

async function openCentralEntries(
  filePath: string,
  limits?: BackupZipLimits
): Promise<{ handle: fs.promises.FileHandle; entries: CentralEntry[]; fileSize: number }> {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error("备份ZIP路径不是普通文件");
    }
    const fileSize = stat.size;
    if (limits && fileSize > limits.maxArchiveBytes) {
      throw new Error(`备份ZIP文件大小超过限制（${fileSize} > ${limits.maxArchiveBytes} 字节）`);
    }
    if (fileSize < 22) {
      throw new Error("备份ZIP文件损坏：文件过小");
    }
    const tailSize = Math.min(fileSize, 22 + 65535);
    const tail = Buffer.alloc(tailSize);
    await readExact(handle, tail, tailSize, fileSize - tailSize);
    let eocdIndex = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) !== 0x06054b50) {
        continue;
      }
      const commentLength = tail.readUInt16LE(i + 20);
      if (i + 22 + commentLength === tail.length) {
        eocdIndex = i;
        break;
      }
    }
    if (eocdIndex < 0) {
      throw new Error("备份ZIP文件损坏：未找到目录结束记录");
    }
    const entryCount = tail.readUInt16LE(eocdIndex + 10);
    const centralDirSize = tail.readUInt32LE(eocdIndex + 12);
    const centralDirOffset = tail.readUInt32LE(eocdIndex + 16);
    if (entryCount === 0xffff || centralDirSize === 0xffffffff || centralDirOffset === 0xffffffff) {
      throw new Error("备份ZIP为ZIP64格式，当前暂不支持归档验证");
    }
    if (limits) {
      if (entryCount > limits.maxEntries) {
        throw new Error(`备份ZIP条目数量超过限制（${entryCount} > ${limits.maxEntries}）`);
      }
      if (centralDirSize > limits.maxCentralDirectoryBytes) {
        throw new Error(`备份ZIP中央目录过大（${centralDirSize} > ${limits.maxCentralDirectoryBytes} 字节）`);
      }
    }
    if (centralDirOffset + centralDirSize > fileSize) {
      throw new Error("备份ZIP文件损坏：中央目录越界");
    }
    const centralDir = Buffer.alloc(centralDirSize);
    await readExact(handle, centralDir, centralDirSize, centralDirOffset);
    const entries: CentralEntry[] = [];
    let offset = 0;
    for (let i = 0; i < entryCount; i++) {
      if (offset + 46 > centralDir.length || centralDir.readUInt32LE(offset) !== 0x02014b50) {
        throw new Error("备份ZIP文件损坏：中央目录记录无效");
      }
      const flags = centralDir.readUInt16LE(offset + 8);
      const method = centralDir.readUInt16LE(offset + 10);
      const crc32 = centralDir.readUInt32LE(offset + 16);
      const compressedSize = centralDir.readUInt32LE(offset + 20);
      const uncompressedSize = centralDir.readUInt32LE(offset + 24);
      const nameLength = centralDir.readUInt16LE(offset + 28);
      const extraLength = centralDir.readUInt16LE(offset + 30);
      const commentLength = centralDir.readUInt16LE(offset + 32);
      const localOffset = centralDir.readUInt32LE(offset + 42);
      const entryEnd = offset + 46 + nameLength + extraLength + commentLength;
      if (entryEnd > centralDir.length) {
        throw new Error("备份ZIP文件损坏：中央目录条目越界");
      }
      const name = centralDir.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
      const extra = centralDir.subarray(offset + 46 + nameLength, offset + 46 + nameLength + extraLength);
      entries.push({
        name,
        flags,
        method,
        crc32,
        compressedSize,
        uncompressedSize,
        localOffset,
        extra: Buffer.from(extra),
      });
      offset = entryEnd;
    }
    const eocdPosition = fileSize - tailSize + eocdIndex;
    if (centralDirOffset + centralDirSize > eocdPosition) {
      throw new Error("备份ZIP文件损坏：中央目录与目录结束记录重叠");
    }
    const seenNames = new Set<string>();
    for (const entry of entries) {
      if (seenNames.has(entry.name)) {
        if (entry.name === "manifest.json") {
          throw new Error("备份ZIP必须且只能包含一个manifest.json");
        }
        throw new Error(`备份ZIP包含重复条目：${entry.name}`);
      }
      seenNames.add(entry.name);
    }
    const sortedEntries = [...entries].sort((a, b) => a.localOffset - b.localOffset);
    let previousEnd = 0;
    for (const entry of sortedEntries) {
      if (entry.localOffset < previousEnd) {
        throw new Error(`备份ZIP条目数据区重叠：${entry.name}`);
      }
      if (entry.localOffset + 30 > centralDirOffset) {
        throw new Error(`备份ZIP本地文件头侵入中央目录区域：${entry.name}`);
      }
      const localHeader = Buffer.alloc(30);
      await readExact(handle, localHeader, 30, entry.localOffset);
      if (localHeader.readUInt32LE(0) !== 0x04034b50) {
        throw new Error(`备份ZIP文件损坏：条目本地头无效（${entry.name}）`);
      }
      const localFlags = localHeader.readUInt16LE(6);
      const nameLength = localHeader.readUInt16LE(26);
      const extraLength = localHeader.readUInt16LE(28);
      const dataStart = entry.localOffset + 30 + nameLength + extraLength;
      const descriptorBytes = (localFlags & 0x0008) !== 0 ? 12 : 0;
      const dataEnd = dataStart + entry.compressedSize + descriptorBytes;
      if (dataStart < entry.localOffset || dataEnd > centralDirOffset) {
        throw new Error(`备份ZIP本地文件数据区侵入中央目录区域：${entry.name}`);
      }
      previousEnd = dataEnd;
    }
    return { handle, entries, fileSize };
  } catch (e) {
    await handle.close().catch(() => undefined);
    throw e;
  }
}

async function getEntryDataStart(handle: fs.promises.FileHandle, entry: CentralEntry, fileSize: number) {
  if (entry.localOffset + 30 > fileSize) {
    throw new Error(`备份ZIP文件损坏：条目本地头越界（${entry.name}）`);
  }
  const localHeader = Buffer.alloc(30);
  await readExact(handle, localHeader, 30, entry.localOffset);
  if (localHeader.readUInt32LE(0) !== 0x04034b50) {
    throw new Error(`备份ZIP文件损坏：条目本地头无效（${entry.name}）`);
  }
  const localFlags = localHeader.readUInt16LE(6);
  const localMethod = localHeader.readUInt16LE(8);
  const localCrc32 = localHeader.readUInt32LE(14);
  const localCompressedSize = localHeader.readUInt32LE(18);
  const localUncompressedSize = localHeader.readUInt32LE(22);
  const nameLength = localHeader.readUInt16LE(26);
  const extraLength = localHeader.readUInt16LE(28);
  const localNameStart = entry.localOffset + 30;
  const localExtraStart = localNameStart + nameLength;
  const dataStart = localExtraStart + extraLength;
  if (dataStart > fileSize) {
    throw new Error(`备份ZIP文件损坏：条目本地头越界（${entry.name}）`);
  }
  const localNameBuffer = Buffer.alloc(nameLength);
  await readExact(handle, localNameBuffer, nameLength, localNameStart);
  const localName = localNameBuffer.toString("utf8");
  if (localName !== entry.name) {
    throw new Error(`备份ZIP本地文件头文件名与中央目录不一致（本地:${localName}，中央:${entry.name}）`);
  }
  if (localMethod !== entry.method) {
    throw new Error(`备份ZIP本地文件头压缩方式与中央目录不一致（${entry.name}）`);
  }
  const flagMask = 0x0001 | 0x0008 | 0x0040 | 0x0800 | 0x2000;
  if ((localFlags & flagMask) !== (entry.flags & flagMask)) {
    throw new Error(`备份ZIP本地文件头标志位与中央目录不一致（${entry.name}）`);
  }
  const localExtra = Buffer.alloc(extraLength);
  if (extraLength > 0) {
    await readExact(handle, localExtra, extraLength, localExtraStart);
  }
  const usesDataDescriptor = (entry.flags & 0x0008) !== 0;
  if (!usesDataDescriptor) {
    if (localCrc32 !== entry.crc32 || localCompressedSize !== entry.compressedSize || localUncompressedSize !== entry.uncompressedSize) {
      throw new Error(`备份ZIP本地文件头与中央目录的CRC或文件大小不一致（${entry.name}）`);
    }
  }
  const localAesInfo = parseWinZipAesExtra(localExtra);
  const centralAesInfo = parseWinZipAesExtra(entry.extra);
  if (entry.method === 99 || localAesInfo || centralAesInfo) {
    if (entry.method !== 99 || !localAesInfo || !centralAesInfo) {
      throw new Error(`备份ZIP本地文件头与中央目录的AES加密扩展信息不一致（${entry.name}）`);
    }
    if (
      localAesInfo.version !== centralAesInfo.version ||
      localAesInfo.vendor !== centralAesInfo.vendor ||
      localAesInfo.strength !== centralAesInfo.strength ||
      localAesInfo.actualMethod !== centralAesInfo.actualMethod
    ) {
      throw new Error(`备份ZIP本地文件头与中央目录的AES加密扩展信息不一致（${entry.name}）`);
    }
  }
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > fileSize) {
    throw new Error(`备份ZIP文件损坏：条目数据越界（${entry.name}）`);
  }
  if (usesDataDescriptor) {
    if (dataEnd + 12 > fileSize) {
      throw new Error(`备份ZIP Data Descriptor越界（${entry.name}）`);
    }
    const descriptorLength = Math.min(16, fileSize - dataEnd);
    const descriptor = Buffer.alloc(descriptorLength);
    await readExact(handle, descriptor, descriptorLength, dataEnd);
    let offset = 0;
    if (descriptorLength >= 16 && descriptor.readUInt32LE(0) === 0x08074b50) {
      offset = 4;
    }
    if (offset + 12 > descriptorLength) {
      throw new Error(`备份ZIP Data Descriptor无效（${entry.name}）`);
    }
    const descCrc32 = descriptor.readUInt32LE(offset);
    const descCompressedSize = descriptor.readUInt32LE(offset + 4);
    const descUncompressedSize = descriptor.readUInt32LE(offset + 8);
    if (descCrc32 !== entry.crc32 || descCompressedSize !== entry.compressedSize || descUncompressedSize !== entry.uncompressedSize) {
      throw new Error(`备份ZIP Data Descriptor与中央目录的CRC或文件大小不一致（${entry.name}）`);
    }
  }
  return dataStart;
}

function parseWinZipAesExtra(extra: Buffer): { version: number; vendor: string; strength: number; actualMethod: number } | null {
  let offset = 0;
  while (offset + 4 <= extra.length) {
    const id = extra.readUInt16LE(offset);
    const size = extra.readUInt16LE(offset + 2);
    if (offset + 4 + size > extra.length) {
      break;
    }
    if (id === 0x9901) {
      if (size < 7) {
        throw new Error("备份ZIP中的AES加密扩展信息损坏");
      }
      const version = extra.readUInt16LE(offset + 4);
      const vendor = extra.subarray(offset + 6, offset + 8).toString("ascii");
      const strength = extra.readUInt8(offset + 8);
      const actualMethod = extra.readUInt16LE(offset + 9);
      if (vendor !== "AE" || version !== 2 || strength !== 3) {
        throw new Error("不支持的AES ZIP加密参数，仅支持WinZip AES-256 AE-2");
      }
      return { version, vendor, strength, actualMethod };
    }
    offset += 4 + size;
  }
  return null;
}

async function processEntry(
  handle: fs.promises.FileHandle,
  entry: CentralEntry,
  fileSize: number,
  opts: {
    password?: string;
    maxBytes?: number;
    outputPath?: string;
    limits?: BackupZipLimits;
    deadline?: number;
  }
): Promise<{ size: number; sha256: string; crc32?: number; data?: Buffer }> {
  const dataStart = await getEntryDataStart(handle, entry, fileSize);
  const isAes = entry.method === 99;
  if (!isAes && entry.flags & 0x0001) {
    throw new Error(`备份ZIP使用了不支持的加密格式（${entry.name}）`);
  }
  if (!isAes && entry.method !== 0 && entry.method !== 8) {
    throw new Error(`备份ZIP使用了不支持的压缩方式（${entry.name}）`);
  }
  if (opts.outputPath && opts.maxBytes !== undefined) {
    throw new Error("备份ZIP条目输出模式不能同时启用内存收集");
  }
  if (opts.maxBytes !== undefined && entry.uncompressedSize > opts.maxBytes) {
    throw new Error(`备份ZIP条目过大（${entry.name}）`);
  }
  const limits = opts.limits;
  if (limits) {
    if (entry.uncompressedSize > limits.maxEntryUncompressedBytes) {
      throw new Error(`备份ZIP条目解压后大小超过限制（${entry.name}）`);
    }
    if (entry.compressedSize > 0 && entry.uncompressedSize > Math.max(entry.compressedSize, 1024) * limits.maxCompressionRatio) {
      throw new Error(`备份ZIP条目压缩比异常（${entry.name}）`);
    }
  }
  let outputStream: fs.WriteStream | undefined;
  let outputError: Error | undefined;
  if (opts.outputPath) {
    outputStream = fs.createWriteStream(opts.outputPath, { flags: "wx", mode: 0o600 });
    outputStream.on("error", error => {
      outputError = error;
    });
  }
  const closeOutputOnError = async () => {
    if (!outputStream) {
      return;
    }
    outputStream.destroy();
    if (opts.outputPath) {
      await fs.promises.rm(opts.outputPath, { force: true }).catch(() => undefined);
    }
  };
  const hash = crypto.createHash("sha256");
  const crc = new Crc32();
  let size = 0;
  const collected: Buffer[] = [];
  const sink = new Writable({
    write(chunk, encoding, callback) {
      if (opts.deadline && Date.now() > opts.deadline) {
        callback(new Error(`备份ZIP处理超时（${entry.name}）`));
        return;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (limits && size > limits.maxEntryUncompressedBytes) {
        callback(new Error(`备份ZIP条目解压后大小超过限制（${entry.name}）`));
        return;
      }
      if (limits && entry.compressedSize > 0 && size > Math.max(entry.compressedSize, 1024) * limits.maxCompressionRatio) {
        callback(new Error(`备份ZIP条目压缩比异常（${entry.name}）`));
        return;
      }
      hash.update(buffer);
      crc.update(buffer);
      if (opts.maxBytes !== undefined) {
        if (size > opts.maxBytes) {
          callback(new Error(`备份ZIP条目过大（${entry.name}）`));
          return;
        }
        collected.push(buffer);
      }
      if (outputStream) {
        if (outputError) {
          callback(outputError);
          return;
        }
        outputStream.write(buffer, error => {
          if (error) {
            callback(error);
            return;
          }
          callback();
        });
        return;
      }
      callback();
    },
  });

  try {
    if (isAes) {
      const aesInfo = parseWinZipAesExtra(entry.extra);
      if (!aesInfo) {
        throw new Error(`备份ZIP缺少AES加密扩展信息（${entry.name}）`);
      }
      if (!opts.password) {
        throw new Error("备份ZIP已使用密码加密，请提供ZIP密码");
      }
      if (entry.compressedSize < 28) {
        throw new Error(`备份ZIP加密条目数据损坏（${entry.name}）`);
      }
      const salt = Buffer.alloc(16);
      const verifier = Buffer.alloc(2);
      const authCode = Buffer.alloc(10);
      await readExact(handle, salt, 16, dataStart);
      await readExact(handle, verifier, 2, dataStart + 16);
      await readExact(handle, authCode, 10, dataStart + entry.compressedSize - 10);
      const keys = deriveWinZipAes256Keys(opts.password, salt);
      if (!keys.passwordVerifier.equals(verifier)) {
        throw new Error(`备份ZIP密码错误或认证失败（${entry.name}）`);
      }
      const ciphertextLength = entry.compressedSize - 28;
      const ciphertextStream =
        ciphertextLength > 0
          ? handle.createReadStream({ start: dataStart + 18, end: dataStart + entry.compressedSize - 11, autoClose: false })
          : Readable.from([]);
      const hmac = crypto.createHmac("sha1", keys.authenticationKey);
      const hmacTransform = new Transform({
        transform(chunk, encoding, callback) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          hmac.update(buffer);
          callback(null, buffer);
        },
      });
      const ctr = new WinZipAesCtrTransform(keys.encryptionKey);
      try {
        if (aesInfo.actualMethod === 8) {
          await pipeline(ciphertextStream, hmacTransform, ctr, zlib.createInflateRaw(), sink);
        } else if (aesInfo.actualMethod === 0) {
          await pipeline(ciphertextStream, hmacTransform, ctr, sink);
        } else {
          throw new Error(`不支持的AES内部压缩方式：${aesInfo.actualMethod}`);
        }
      } catch (e) {
        throw new Error(`备份ZIP解密解压校验失败（${entry.name}）：${(e as Error).message}`);
      }
      const actualAuthCode = hmac.digest().subarray(0, 10);
      if (!actualAuthCode.equals(authCode)) {
        throw new Error(`备份ZIP认证码校验失败：密码错误或文件已篡改（${entry.name}）`);
      }
    } else {
      const compressedStream =
        entry.compressedSize > 0 ? handle.createReadStream({ start: dataStart, end: dataStart + entry.compressedSize - 1, autoClose: false }) : Readable.from([]);
      try {
        if (entry.method === 8) {
          await pipeline(compressedStream, zlib.createInflateRaw(), sink);
        } else {
          await pipeline(compressedStream, sink);
        }
      } catch (e) {
        throw new Error(`备份ZIP条目解压校验失败（${entry.name}）：${(e as Error).message}`);
      }
      const actualCrc = crc.digest();
      if (actualCrc !== entry.crc32) {
        throw new Error(`备份ZIP条目CRC校验失败（${entry.name}）`);
      }
    }

    if (size !== entry.uncompressedSize) {
      throw new Error(`备份ZIP条目大小校验失败（${entry.name}）`);
    }
    if (outputStream) {
      if (outputError) {
        throw outputError;
      }
      await new Promise<void>((resolve, reject) => {
        outputStream!.once("error", reject);
        outputStream!.end(() => resolve());
      });
      if (outputError) {
        throw outputError;
      }
      if (opts.outputPath) {
        await fs.promises.chmod(opts.outputPath, 0o600);
      }
    }
    return {
      size,
      sha256: hash.digest("hex"),
      crc32: crc.digest(),
      data: opts.maxBytes !== undefined ? Buffer.concat(collected) : undefined,
    };
  } catch (e) {
    await closeOutputOnError();
    throw e;
  }
}

export async function readBackupZipManifest(
  zipPath: string,
  opts: { password?: string; limits?: Partial<BackupZipLimits>; timeoutMs?: number } = {}
): Promise<any> {
  const limits = resolveBackupZipLimits(opts.limits);
  const deadline = Date.now() + (opts.timeoutMs ?? limits.timeoutMs);
  const { handle, entries, fileSize } = await openCentralEntries(zipPath, limits);
  try {
    for (const entry of entries) {
      normalizeZipEntryName(entry.name, { allowDirectory: true });
    }
    const fileEntries = entries.filter(entry => !entry.name.endsWith("/"));
    if (fileEntries.length > limits.maxEntries) {
      throw new Error(`备份ZIP条目数量超过限制（${fileEntries.length} > ${limits.maxEntries}）`);
    }
    const manifests = fileEntries.filter(entry => entry.name === "manifest.json");
    if (manifests.length !== 1) {
      throw new Error("备份ZIP必须且只能包含一个manifest.json");
    }
    const manifestEntry = manifests[0];
    const manifestResult = await processEntry(handle, manifestEntry, fileSize, {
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
    if (manifest?.format_version !== 1 || !Array.isArray(manifest?.files)) {
      throw new Error("备份ZIP中的manifest.json版本或结构无效");
    }
    for (const file of manifest.files) {
      if (!file || typeof file.name !== "string" || file.name === "manifest.json") {
        throw new Error("备份ZIP中的manifest.json文件列表无效");
      }
      normalizeZipEntryName(file.name);
    }
    return manifest;
  } finally {
    await handle.close();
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
  const { handle, entries, fileSize } = await openCentralEntries(zipPath, limits);
  try {
    for (const entry of entries) {
      normalizeZipEntryName(entry.name, { allowDirectory: true });
    }
    const fileEntries = entries.filter(entry => !entry.name.endsWith("/"));
    if (fileEntries.length > limits.maxEntries) {
      throw new Error(`备份ZIP条目数量超过限制（${fileEntries.length} > ${limits.maxEntries}）`);
    }
    const manifests = fileEntries.filter(entry => entry.name === "manifest.json");
    if (manifests.length !== 1) {
      throw new Error("备份ZIP必须且只能包含一个manifest.json");
    }
    const manifestEntry = manifests[0];
    const manifestResult = await processEntry(handle, manifestEntry, fileSize, {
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
    if (manifest?.format_version !== 1 || !Array.isArray(manifest?.files)) {
      throw new Error("备份ZIP中的manifest.json版本或结构无效");
    }
    const expectedFiles = new Map<string, { name: string; size: number; sha256: string }>();
    for (const file of manifest.files) {
      if (!file || typeof file.name !== "string" || file.name === "manifest.json" || expectedFiles.has(file.name)) {
        throw new Error("备份ZIP中的manifest.json文件列表无效");
      }
      normalizeZipEntryName(file.name);
      expectedFiles.set(file.name, file);
    }
    let totalUncompressedBytes = manifestResult.size;
    for (const entry of fileEntries) {
      if (entry.name === "manifest.json") {
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error("备份ZIP校验超时");
      }
      const expected = expectedFiles.get(entry.name);
      if (!expected) {
        throw new Error(`备份ZIP包含manifest中未记录的文件：${entry.name}`);
      }
      const verified = await processEntry(handle, entry, fileSize, { password: opts.password, limits, deadline });
      if (verified.size !== expected.size || verified.sha256 !== expected.sha256) {
        throw new Error(`备份ZIP条目与manifest校验不一致：${entry.name}`);
      }
      totalUncompressedBytes += verified.size;
      if (totalUncompressedBytes > limits.maxTotalUncompressedBytes) {
        throw new Error(`备份ZIP解压总大小超过限制（${totalUncompressedBytes} > ${limits.maxTotalUncompressedBytes} 字节）`);
      }
      expectedFiles.delete(entry.name);
    }
    if (expectedFiles.size > 0) {
      throw new Error(`备份ZIP缺少manifest中记录的文件：${Array.from(expectedFiles.keys()).join(", ")}`);
    }
    return manifest;
  } finally {
    await handle.close();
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
  const { handle, entries, fileSize } = await openCentralEntries(zipPath, limits);
  try {
    const entry = entries.find(item => item.name === normalizedName);
    if (!entry) {
      throw new Error(`备份ZIP中不存在条目：${entryName}`);
    }
    const maxMemoryBytes = Math.min(limits.maxEntryUncompressedBytes, 256 * 1024 * 1024);
    const result = await processEntry(handle, entry, fileSize, {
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
    await handle.close();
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
  const { handle, entries, fileSize } = await openCentralEntries(zipPath, limits);
  try {
    const entry = entries.find(item => item.name === normalizedName);
    if (!entry) {
      throw new Error(`备份ZIP中不存在条目：${entryName}`);
    }
    const result = await processEntry(handle, entry, fileSize, {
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
    await handle.close();
  }
}
export async function inspectBackupZipEncryption(zipPath: string, opts: { limits?: Partial<BackupZipLimits> } = {}): Promise<"plain" | "password"> {
  const limits = resolveBackupZipLimits(opts.limits);
  const { handle, entries } = await openCentralEntries(zipPath, limits);
  try {
    const encrypted = entries.some(entry => !entry.name.endsWith("/") && (entry.method === 99 || (entry.flags & 0x0001) !== 0));
    return encrypted ? "password" : "plain";
  } finally {
    await handle.close();
  }
}

export async function assertBackupZipManifestEntry(zipPath: string, opts: { limits?: Partial<BackupZipLimits> } = {}): Promise<void> {
  const limits = resolveBackupZipLimits(opts.limits);
  const { handle, entries } = await openCentralEntries(zipPath, limits);
  try {
    for (const entry of entries) {
      normalizeZipEntryName(entry.name, { allowDirectory: true });
    }
    const manifests = entries.filter(entry => !entry.name.endsWith("/") && entry.name === "manifest.json");
    if (manifests.length !== 1) {
      throw new Error("备份ZIP必须且只能包含一个manifest.json");
    }
  } finally {
    await handle.close();
  }
}
