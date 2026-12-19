import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ILogger } from "@certd/basic";
import { buildWinZipAesExtra, deriveWinZipAes256Keys, WinZipAesCtrTransform } from "./winzip-aes.js";

export type WinZipAesEntry = {
  name: string;
  sourcePath?: string;
  content?: Buffer;
  size: number;
};

type CentralDirectoryEntry = {
  name: Buffer;
  flags: number;
  time: number;
  date: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
  extra: Buffer;
};

function getDosDateTime(date: Date) {
  const year = Math.max(1980, date.getFullYear());
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, date: day };
}

function buildLocalHeader(opts: {
  name: Buffer;
  extra: Buffer;
  flags: number;
  time: number;
  date: number;
  compressedSize: number;
  uncompressedSize: number;
}) {
  const header = Buffer.alloc(30 + opts.name.length + opts.extra.length);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(51, 4);
  header.writeUInt16LE(opts.flags, 6);
  header.writeUInt16LE(99, 8);
  header.writeUInt16LE(opts.time, 10);
  header.writeUInt16LE(opts.date, 12);
  header.writeUInt32LE(0, 14);
  header.writeUInt32LE(opts.compressedSize, 18);
  header.writeUInt32LE(opts.uncompressedSize, 22);
  header.writeUInt16LE(opts.name.length, 26);
  header.writeUInt16LE(opts.extra.length, 28);
  opts.name.copy(header, 30);
  opts.extra.copy(header, 30 + opts.name.length);
  return header;
}

async function writeAt(handle: fs.promises.FileHandle, buffer: Buffer, position: number) {
  let offset = 0;
  while (offset < buffer.length) {
    const result = await handle.write(buffer, offset, buffer.length - offset, position + offset);
    if (result.bytesWritten <= 0) {
      throw new Error("写入AES加密ZIP失败");
    }
    offset += result.bytesWritten;
  }
}

function assertZip32Limit(value: number, label: string) {
  if (value > 0xfffffffe) {
    throw new Error(`${label}超过ZIP32格式4GB限制，无法使用ZIP密码模式`);
  }
}

export async function createWinZipAes256Zip(opts: {
  outputPath: string;
  entries: WinZipAesEntry[];
  password: string;
  logger: ILogger;
}): Promise<void> {
  const { outputPath, entries, password, logger } = opts;
  if (!password) {
    throw new Error("ZIP密码不能为空");
  }
  if (entries.length > 65535) {
    throw new Error("文件数量超过ZIP格式限制，无法使用ZIP密码模式");
  }
  const outputDir = path.dirname(outputPath);
  if (!fs.existsSync(outputDir)) {
    await fs.promises.mkdir(outputDir, { recursive: true });
  }
  const handle = await fs.promises.open(outputPath, "w", 0o600);
  try {
    const dosDateTime = getDosDateTime(new Date());
    const centralEntries: CentralDirectoryEntry[] = [];
    let localOffset = 0;
    for (const entry of entries) {
      assertZip32Limit(entry.size, "文件大小");
      const name = Buffer.from(entry.name, "utf8");
      const flags = 0x0001 | (/[^\x00-\x7f]/.test(entry.name) ? 0x0800 : 0);
      const extra = buildWinZipAesExtra(8);
      const placeholderHeader = buildLocalHeader({
        name,
        extra,
        flags,
        time: dosDateTime.time,
        date: dosDateTime.date,
        compressedSize: 0,
        uncompressedSize: entry.size,
      });
      await writeAt(handle, placeholderHeader, localOffset);
      let position = localOffset + placeholderHeader.length;

      const salt = crypto.randomBytes(16);
      const keys = deriveWinZipAes256Keys(password, salt);
      await writeAt(handle, Buffer.concat([salt, keys.passwordVerifier]), position);
      position += 18;
      const hmac = crypto.createHmac("sha1", keys.authenticationKey);
      let ciphertextSize = 0;

      const source = entry.sourcePath
        ? fs.createReadStream(entry.sourcePath)
        : Readable.from([entry.content || Buffer.alloc(0)]);
      const deflate = zlib.createDeflateRaw();
      const ctr = new WinZipAesCtrTransform(keys.encryptionKey);
      const sink = new Writable({
        write(chunk, encoding, callback) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          hmac.update(buffer);
          ciphertextSize += buffer.length;
          writeAt(handle, buffer, position)
            .then(() => {
              position += buffer.length;
              callback();
            })
            .catch(callback);
        },
      });
      await pipeline(source, deflate, ctr, sink);
      const authCode = hmac.digest().subarray(0, 10);
      await writeAt(handle, authCode, position);
      position += 10;
      const compressedSize = 16 + 2 + ciphertextSize + 10;
      assertZip32Limit(compressedSize, "压缩后文件大小");
      const finalHeader = buildLocalHeader({
        name,
        extra,
        flags,
        time: dosDateTime.time,
        date: dosDateTime.date,
        compressedSize,
        uncompressedSize: entry.size,
      });
      await writeAt(handle, finalHeader, localOffset);
      centralEntries.push({
        name,
        flags,
        time: dosDateTime.time,
        date: dosDateTime.date,
        compressedSize,
        uncompressedSize: entry.size,
        localOffset,
        extra,
      });
      localOffset = position;
      logger.info(`已写入AES-256加密ZIP条目：${entry.name}（${entry.size} bytes）`);
    }

    const centralDirOffset = localOffset;
    let centralDirSize = 0;
    for (const entry of centralEntries) {
      const header = Buffer.alloc(46 + entry.name.length + entry.extra.length);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE((3 << 8) | 51, 4);
      header.writeUInt16LE(51, 6);
      header.writeUInt16LE(entry.flags, 8);
      header.writeUInt16LE(99, 10);
      header.writeUInt16LE(entry.time, 12);
      header.writeUInt16LE(entry.date, 14);
      header.writeUInt32LE(0, 16);
      header.writeUInt32LE(entry.compressedSize, 20);
      header.writeUInt32LE(entry.uncompressedSize, 24);
      header.writeUInt16LE(entry.name.length, 28);
      header.writeUInt16LE(entry.extra.length, 30);
      header.writeUInt16LE(0, 32);
      header.writeUInt16LE(0, 34);
      header.writeUInt16LE(0, 36);
      header.writeUInt32LE(0, 38);
      header.writeUInt32LE(entry.localOffset, 42);
      entry.name.copy(header, 46);
      entry.extra.copy(header, 46 + entry.name.length);
      await writeAt(handle, header, localOffset);
      localOffset += header.length;
      centralDirSize += header.length;
    }
    assertZip32Limit(centralDirOffset, "ZIP目录偏移");
    assertZip32Limit(centralDirSize, "ZIP目录大小");
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(centralEntries.length, 8);
    eocd.writeUInt16LE(centralEntries.length, 10);
    eocd.writeUInt32LE(centralDirSize, 12);
    eocd.writeUInt32LE(centralDirOffset, 16);
    eocd.writeUInt16LE(0, 20);
    await writeAt(handle, eocd, localOffset);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.promises.chmod(outputPath, 0o600);
  const stat = await fs.promises.stat(outputPath);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error("AES加密ZIP文件为空");
  }
}
