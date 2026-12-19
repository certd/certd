import fs from "node:fs";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ILogger } from "@certd/basic";
import { hashFile } from "./hash.js";

const HEADER_MAGIC = Buffer.from("CDBKENC1", "ascii");
const FORMAT_VERSION = 1;
const CIPHER_AES_256_GCM = 1;
const KDF_SCRYPT = 1;
const KDF_RAW_KEY = 2;
const HEADER_LENGTH = 40;
const SALT_LENGTH = 16;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

export type BackupDecryptResult = {
  kdf: "scrypt" | "raw-key";
};

function derivePasswordKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      password,
      salt,
      32,
      {
        N: SCRYPT_N,
        r: SCRYPT_R,
        p: SCRYPT_P,
        maxmem: SCRYPT_MAXMEM,
      },
      (error, derivedKey) => {
        if (error) {
          reject(error);
        } else {
          resolve(derivedKey);
        }
      }
    );
  });
}

export function parseBackupEncryptionKey(key: string): Buffer {
  const trimmed = key.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  const normalized = trimmed.replaceAll("-", "+").replaceAll("_", "/");
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    const buffer = Buffer.from(normalized, "base64");
    if (buffer.length === 32) {
      return buffer;
    }
  }
  throw new Error("加密密钥格式无效：请使用32字节密钥（64位十六进制或Base64字符串，可用 openssl rand -hex 32 生成）");
}

function buildHeader(kdfId: number, salt: Buffer, iv: Buffer) {
  const header = Buffer.alloc(HEADER_LENGTH);
  HEADER_MAGIC.copy(header, 0);
  header.writeUInt8(FORMAT_VERSION, 8);
  header.writeUInt8(CIPHER_AES_256_GCM, 9);
  header.writeUInt8(kdfId, 10);
  header.writeUInt8(0, 11);
  salt.copy(header, 12, 0, SALT_LENGTH);
  iv.copy(header, 28, 0, IV_LENGTH);
  return header;
}

function parseHeader(header: Buffer) {
  if (header.length !== HEADER_LENGTH || !header.subarray(0, 8).equals(HEADER_MAGIC)) {
    throw new Error("备份加密文件格式无效");
  }
  const version = header.readUInt8(8);
  if (version !== FORMAT_VERSION) {
    throw new Error(`不支持的备份加密格式版本：${version}`);
  }
  const cipherId = header.readUInt8(9);
  if (cipherId !== CIPHER_AES_256_GCM) {
    throw new Error(`不支持的备份加密算法：${cipherId}`);
  }
  const kdfId = header.readUInt8(10);
  if (kdfId !== KDF_SCRYPT && kdfId !== KDF_RAW_KEY) {
    throw new Error(`不支持的备份密钥派生方式：${kdfId}`);
  }
  return {
    kdfId,
    salt: header.subarray(12, 12 + SALT_LENGTH),
    iv: header.subarray(28, 28 + IV_LENGTH),
  };
}

export async function encryptBackupArchive(opts: {
  inputPath: string;
  outputPath: string;
  password?: string;
  key?: string;
  logger?: ILogger;
  signal?: AbortSignal;
}): Promise<{ size: number; sha256: string; algorithm: "aes-256-gcm" }> {
  const { inputPath, outputPath, password, key, logger, signal } = opts;
  if (password && key) {
    throw new Error("备份加密密码和加密密钥只能填写一个");
  }
  if (!password && !key) {
    throw new Error("未提供备份加密密码或加密密钥");
  }
  if (signal?.aborted) {
    throw new Error("数据库备份已取消");
  }

  let kdfId: number;
  let salt: Buffer;
  let dataKey: Buffer;
  if (password) {
    kdfId = KDF_SCRYPT;
    salt = crypto.randomBytes(SALT_LENGTH);
    dataKey = await derivePasswordKey(password, salt);
  } else {
    kdfId = KDF_RAW_KEY;
    salt = Buffer.alloc(SALT_LENGTH);
    dataKey = parseBackupEncryptionKey(key as string);
  }
  const iv = crypto.randomBytes(IV_LENGTH);
  const header = buildHeader(kdfId, salt, iv);
  const output = fs.createWriteStream(outputPath, { flags: "w", mode: 0o600 });
  try {
    await new Promise<void>((resolve, reject) => {
      output.write(header, error => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
    const cipher = crypto.createCipheriv("aes-256-gcm", dataKey, iv);
    cipher.setAAD(header);
    const source = fs.createReadStream(inputPath);
    if (signal) {
      await pipeline(source, cipher, output, { signal });
    } else {
      await pipeline(source, cipher, output);
    }
    const tag = cipher.getAuthTag();
    await fs.promises.appendFile(outputPath, tag);
    await fs.promises.chmod(outputPath, 0o600);
  } catch (e) {
    output.destroy();
    await fs.promises.rm(outputPath, { force: true }).catch(() => undefined);
    if (signal?.aborted) {
      throw new Error("数据库备份已取消");
    }
    throw e;
  }
  const stat = await fs.promises.stat(outputPath);
  if (!stat.isFile() || stat.size <= HEADER_LENGTH + TAG_LENGTH) {
    await fs.promises.rm(outputPath, { force: true }).catch(() => undefined);
    throw new Error("加密后的备份文件为空");
  }
  const hash = await hashFile(outputPath);
  logger?.info(`备份文件已使用AES-256-GCM认证加密`);
  return { size: stat.size, sha256: hash.sha256, algorithm: "aes-256-gcm" };
}

async function readExact(handle: fs.promises.FileHandle, buffer: Buffer, length: number, position: number) {
  let offset = 0;
  while (offset < length) {
    const result = await handle.read(buffer, offset, length - offset, position + offset);
    if (result.bytesRead <= 0) {
      throw new Error("备份加密文件已截断或格式无效");
    }
    offset += result.bytesRead;
  }
}

export async function decryptBackupArchive(opts: {
  inputPath: string;
  outputPath: string;
  password?: string;
  key?: string;
  signal?: AbortSignal;
}): Promise<BackupDecryptResult> {
  const { inputPath, outputPath, password, key, signal } = opts;
  if (password && key) {
    throw new Error("解密密码和解密密钥只能提供一个");
  }
  const handle = await fs.promises.open(inputPath, "r");
  let fileSize: number;
  let headerBuffer: Buffer;
  let tag: Buffer;
  try {
    const stat = await handle.stat();
    fileSize = stat.size;
    if (fileSize < HEADER_LENGTH + TAG_LENGTH) {
      throw new Error("备份加密文件长度无效，可能已被截断");
    }
    headerBuffer = Buffer.alloc(HEADER_LENGTH);
    await readExact(handle, headerBuffer, HEADER_LENGTH, 0);
    tag = Buffer.alloc(TAG_LENGTH);
    await readExact(handle, tag, TAG_LENGTH, fileSize - TAG_LENGTH);
  } finally {
    await handle.close();
  }
  const { kdfId, salt, iv } = parseHeader(headerBuffer);
  let dataKey: Buffer;
  let kdf: "scrypt" | "raw-key";
  if (kdfId === KDF_SCRYPT) {
    if (!password) {
      throw new Error("该备份使用密码加密，请提供解密密码");
    }
    kdf = "scrypt";
    dataKey = await derivePasswordKey(password, salt);
  } else {
    if (!key) {
      throw new Error("该备份使用密钥加密，请提供解密密钥");
    }
    kdf = "raw-key";
    dataKey = parseBackupEncryptionKey(key);
  }
  const ciphertextLength = fileSize - HEADER_LENGTH - TAG_LENGTH;
  const decipher = crypto.createDecipheriv("aes-256-gcm", dataKey, iv);
  decipher.setAAD(headerBuffer);
  decipher.setAuthTag(tag);
  const input =
    ciphertextLength > 0
      ? fs.createReadStream(inputPath, { start: HEADER_LENGTH, end: fileSize - TAG_LENGTH - 1 })
      : Readable.from([]);
  const output = fs.createWriteStream(outputPath, { flags: "w", mode: 0o600 });
  try {
    if (signal) {
      await pipeline(input, decipher, output, { signal });
    } else {
      await pipeline(input, decipher, output);
    }
    await fs.promises.chmod(outputPath, 0o600);
  } catch (e) {
    output.destroy();
    await fs.promises.rm(outputPath, { force: true }).catch(() => undefined);
    if (signal?.aborted) {
      throw new Error("数据库备份解密已取消");
    }
    throw new Error("备份文件解密失败：密码/密钥错误或文件已损坏");
  }
  return { kdf };
}
