import fs from "node:fs";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Crc32 } from "./crc32.js";

type CentralEntry = {
  name: string;
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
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

async function readCentralEntries(filePath: string): Promise<{ entries: CentralEntry[]; fileSize: number }> {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const stat = await handle.stat();
    const fileSize = stat.size;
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
      entries.push({
        name,
        flags,
        method,
        crc32,
        compressedSize,
        uncompressedSize,
        localOffset,
      });
      offset = entryEnd;
    }
    return { entries, fileSize };
  } finally {
    await handle.close();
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
  const nameLength = localHeader.readUInt16LE(26);
  const extraLength = localHeader.readUInt16LE(28);
  const dataStart = entry.localOffset + 30 + nameLength + extraLength;
  if (dataStart + entry.compressedSize > fileSize) {
    throw new Error(`备份ZIP文件损坏：条目数据越界（${entry.name}）`);
  }
  return dataStart;
}

async function readEntryBuffer(filePath: string, handle: fs.promises.FileHandle, entry: CentralEntry, fileSize: number, maxBytes?: number) {
  if (entry.flags & 0x0001) {
    throw new Error(`备份ZIP不支持已加密条目验证（${entry.name}）`);
  }
  if (maxBytes !== undefined && entry.uncompressedSize > maxBytes) {
    throw new Error(`备份ZIP条目过大（${entry.name}）`);
  }
  const dataStart = await getEntryDataStart(handle, entry, fileSize);
  const compressed = Buffer.alloc(entry.compressedSize);
  if (entry.compressedSize > 0) {
    await readExact(handle, compressed, entry.compressedSize, dataStart);
  }
  let data: Buffer;
  if (entry.method === 8) {
    data = zlib.inflateRawSync(compressed);
  } else if (entry.method === 0) {
    data = compressed;
  } else {
    throw new Error(`备份ZIP使用不支持的压缩方式（${entry.name}）`);
  }
  if (data.length !== entry.uncompressedSize) {
    throw new Error(`备份ZIP条目大小校验失败（${entry.name}）`);
  }
  const crc = new Crc32();
  crc.update(data);
  if (crc.digest() !== entry.crc32) {
    throw new Error(`备份ZIP条目CRC校验失败（${entry.name}）`);
  }
  return data;
}

async function verifyEntryStream(filePath: string, handle: fs.promises.FileHandle, entry: CentralEntry, fileSize: number) {
  if (entry.flags & 0x0001) {
    throw new Error(`备份ZIP不支持已加密条目验证（${entry.name}）`);
  }
  const dataStart = await getEntryDataStart(handle, entry, fileSize);
  const hash = crypto.createHash("sha256");
  const crc = new Crc32();
  let size = 0;
  const sink = new Writable({
    write(chunk, encoding, callback) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      hash.update(buffer);
      crc.update(buffer);
      callback();
    },
  });
  const compressedStream =
    entry.compressedSize > 0 ? fs.createReadStream(filePath, { start: dataStart, end: dataStart + entry.compressedSize - 1 }) : Readable.from([]);
  try {
    if (entry.method === 8) {
      await pipeline(compressedStream, zlib.createInflateRaw(), sink);
    } else if (entry.method === 0) {
      await pipeline(compressedStream, sink);
    } else {
      throw new Error(`不支持的压缩方式：${entry.method}`);
    }
  } catch (e) {
    throw new Error(`备份ZIP条目解压校验失败（${entry.name}）：${(e as Error).message}`);
  }
  return {
    size,
    crc32: crc.digest(),
    sha256: hash.digest("hex"),
  };
}

export async function verifyBackupZip(zipPath: string): Promise<{
  format_version: 1;
  database_type: string;
  created_at: string;
  files: Array<{ name: string; size: number; sha256: string }>;
}> {
  const { entries, fileSize } = await readCentralEntries(zipPath);
  const fileEntries = entries.filter(entry => !entry.name.endsWith("/"));
  const manifestEntry = fileEntries.find(entry => entry.name === "manifest.json");
  if (!manifestEntry) {
    throw new Error("备份ZIP缺少manifest.json");
  }
  const handle = await fs.promises.open(zipPath, "r");
  try {
    const manifestBuffer = await readEntryBuffer(zipPath, handle, manifestEntry, fileSize, 1024 * 1024);
    let manifest: any;
    try {
      manifest = JSON.parse(manifestBuffer.toString("utf8"));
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
      expectedFiles.set(file.name, file);
    }
    for (const entry of fileEntries) {
      if (entry.name === "manifest.json") {
        continue;
      }
      const expected = expectedFiles.get(entry.name);
      if (!expected) {
        throw new Error(`备份ZIP包含manifest中未记录的文件：${entry.name}`);
      }
      const verified = await verifyEntryStream(zipPath, handle, entry, fileSize);
      if (verified.size !== entry.uncompressedSize || verified.crc32 !== entry.crc32) {
        throw new Error(`备份ZIP条目头部校验失败：${entry.name}`);
      }
      if (verified.size !== expected.size || verified.sha256 !== expected.sha256) {
        throw new Error(`备份ZIP条目与manifest校验不一致：${entry.name}`);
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
