import fs from "node:fs";
import zlib from "node:zlib";
import crypto from "node:crypto";
import path from "node:path";
import type { ILogger } from "@certd/basic";
import { crc32Update } from "./crc32.js";

export type EncryptedZipEntry = {
  name: string;
  sourcePath?: string;
  content?: Buffer;
  size: number;
  crc32: number;
};

class ZipCrypto {
  private key0 = 0x12345678;
  private key1 = 0x23456789;
  private key2 = 0x34567890;

  constructor(password: string) {
    const passwordBytes = Buffer.from(password, "utf8");
    for (const byte of passwordBytes) {
      this.updateKeys(byte);
    }
  }

  private updateKeys(byte: number) {
    this.key0 = crc32Update(this.key0, byte);
    this.key1 = (Math.imul((this.key1 + (this.key0 & 0xff)) >>> 0, 134775813) + 1) >>> 0;
    this.key2 = crc32Update(this.key2, (this.key1 >>> 24) & 0xff);
  }

  private decryptByte() {
    const temp = this.key2 | 2;
    return (Math.imul(temp, temp ^ 1) >>> 8) & 0xff;
  }

  encryptByte(byte: number) {
    const encrypted = byte ^ this.decryptByte();
    this.updateKeys(byte);
    return encrypted;
  }

  encryptBuffer(buffer: Buffer) {
    const result = Buffer.allocUnsafe(buffer.length);
    for (let i = 0; i < buffer.length; i++) {
      result[i] = this.encryptByte(buffer[i]);
    }
    return result;
  }
}

type CentralDirectoryEntry = {
  name: Buffer;
  flags: number;
  method: number;
  time: number;
  date: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
};

function getDosDateTime(date: Date) {
  const year = Math.max(1980, date.getFullYear());
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, date: day };
}

function buildLocalHeader(opts: {
  name: Buffer;
  flags: number;
  method: number;
  time: number;
  date: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
}) {
  const header = Buffer.alloc(30 + opts.name.length);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(opts.flags, 6);
  header.writeUInt16LE(opts.method, 8);
  header.writeUInt16LE(opts.time, 10);
  header.writeUInt16LE(opts.date, 12);
  header.writeUInt32LE(opts.crc32, 14);
  header.writeUInt32LE(opts.compressedSize, 18);
  header.writeUInt32LE(opts.uncompressedSize, 22);
  header.writeUInt16LE(opts.name.length, 26);
  header.writeUInt16LE(0, 28);
  opts.name.copy(header, 30);
  return header;
}

async function writeAt(handle: fs.promises.FileHandle, buffer: Buffer, position: number) {
  let offset = 0;
  while (offset < buffer.length) {
    const result = await handle.write(buffer, offset, buffer.length - offset, position + offset);
    if (result.bytesWritten <= 0) {
      throw new Error("写入加密ZIP失败");
    }
    offset += result.bytesWritten;
  }
}

function assertZip32Limit(value: number, label: string) {
  if (value > 0xfffffffe) {
    throw new Error(`${label}超过ZIP32格式4GB限制，无法使用ZIP密码模式`);
  }
}

export async function createEncryptedZip(opts: {
  outputPath: string;
  entries: EncryptedZipEntry[];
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
      const method = 8;
      const placeholderHeader = buildLocalHeader({
        name,
        flags,
        method,
        time: dosDateTime.time,
        date: dosDateTime.date,
        crc32: entry.crc32,
        compressedSize: 0,
        uncompressedSize: entry.size,
      });
      await writeAt(handle, placeholderHeader, localOffset);
      let position = localOffset + placeholderHeader.length;

      const zipCrypto = new ZipCrypto(password);
      const checkByte = (entry.crc32 >>> 24) & 0xff;
      const cryptoHeaderPlain = Buffer.concat([crypto.randomBytes(11), Buffer.from([checkByte])]);
      await writeAt(handle, zipCrypto.encryptBuffer(cryptoHeaderPlain), position);
      position += 12;
      let compressedSize = 12;

      if (entry.sourcePath) {
        const source = fs.createReadStream(entry.sourcePath);
        const deflate = zlib.createDeflateRaw();
        source.on("error", error => {
          deflate.destroy(error);
        });
        source.pipe(deflate);
        try {
          for await (const chunk of deflate) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const encrypted = zipCrypto.encryptBuffer(buffer);
            await writeAt(handle, encrypted, position);
            position += encrypted.length;
            compressedSize += buffer.length;
          }
        } finally {
          source.destroy();
        }
      } else {
        const content = entry.content || Buffer.alloc(0);
        const deflated = zlib.deflateRawSync(content);
        const encrypted = zipCrypto.encryptBuffer(deflated);
        await writeAt(handle, encrypted, position);
        position += encrypted.length;
        compressedSize += deflated.length;
      }

      assertZip32Limit(compressedSize, "压缩后文件大小");
      const finalHeader = buildLocalHeader({
        name,
        flags,
        method,
        time: dosDateTime.time,
        date: dosDateTime.date,
        crc32: entry.crc32,
        compressedSize,
        uncompressedSize: entry.size,
      });
      await writeAt(handle, finalHeader, localOffset);
      centralEntries.push({
        name,
        flags,
        method,
        time: dosDateTime.time,
        date: dosDateTime.date,
        crc32: entry.crc32,
        compressedSize,
        uncompressedSize: entry.size,
        localOffset,
      });
      localOffset = position;
      logger.info(`已写入加密ZIP文件条目：${entry.name}（${entry.size} bytes）`);
    }

    const centralDirOffset = localOffset;
    let centralDirSize = 0;
    for (const entry of centralEntries) {
      const header = Buffer.alloc(46 + entry.name.length);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE((3 << 8) | 20, 4);
      header.writeUInt16LE(20, 6);
      header.writeUInt16LE(entry.flags, 8);
      header.writeUInt16LE(entry.method, 10);
      header.writeUInt16LE(entry.time, 12);
      header.writeUInt16LE(entry.date, 14);
      header.writeUInt32LE(entry.crc32, 16);
      header.writeUInt32LE(entry.compressedSize, 20);
      header.writeUInt32LE(entry.uncompressedSize, 24);
      header.writeUInt16LE(entry.name.length, 28);
      header.writeUInt16LE(0, 30);
      header.writeUInt16LE(0, 32);
      header.writeUInt16LE(0, 34);
      header.writeUInt16LE(0, 36);
      header.writeUInt32LE(0, 38);
      header.writeUInt32LE(entry.localOffset, 42);
      entry.name.copy(header, 46);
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
    throw new Error("加密ZIP文件为空");
  }
}
