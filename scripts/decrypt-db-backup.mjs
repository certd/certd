#!/usr/bin/env node
import fs from "node:fs";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const HEADER_MAGIC = Buffer.from("CDBKENC1", "ascii");
const HEADER_LENGTH = 40;
const SALT_LENGTH = 16;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

function usage() {
  console.error(
    "用法:\n" +
      "  node scripts/decrypt-db-backup.mjs --input backup.zip.enc --output backup.zip --password '密码'\n" +
      "  node scripts/decrypt-db-backup.mjs --input backup.zip.enc --output backup.zip --key '<64位hex或Base64密钥>'\n" +
      "可选 --password-file <文件> / --key-file <文件> 避免在命令行暴露密钥"
  );
  process.exit(1);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === "--help" || key === "-h") {
      usage();
    }
    if (!key.startsWith("--")) {
      usage();
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      usage();
    }
    args[key.slice(2)] = value;
    i++;
  }
  if (!args.input || !args.output) {
    usage();
  }
  return args;
}

function parseKey(key) {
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
  throw new Error("加密密钥格式无效：需要32字节Hex或Base64密钥");
}

function derivePasswordKey(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 32, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM }, (error, key) => {
      if (error) {
        reject(error);
      } else {
        resolve(key);
      }
    });
  });
}

async function readExact(handle, buffer, length, position) {
  let offset = 0;
  while (offset < length) {
    const result = await handle.read(buffer, offset, length - offset, position + offset);
    if (result.bytesRead <= 0) {
      throw new Error("备份加密文件已截断或格式无效");
    }
    offset += result.bytesRead;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let password = args.password;
  let key = args.key;
  if (args["password-file"]) {
    password = fs.readFileSync(args["password-file"], "utf8").replace(/\r?\n$/, "");
  }
  if (args["key-file"]) {
    key = fs.readFileSync(args["key-file"], "utf8").trim();
  }
  if ((password && key) || (!password && !key)) {
    throw new Error("必须且只能提供密码或密钥其中一种");
  }
  const handle = await fs.promises.open(args.input, "r");
  let fileSize;
  let header;
  let tag;
  try {
    const stat = await handle.stat();
    fileSize = stat.size;
    if (fileSize < HEADER_LENGTH + TAG_LENGTH) {
      throw new Error("备份加密文件长度无效，可能已被截断");
    }
    header = Buffer.alloc(HEADER_LENGTH);
    await readExact(handle, header, HEADER_LENGTH, 0);
    tag = Buffer.alloc(TAG_LENGTH);
    await readExact(handle, tag, TAG_LENGTH, fileSize - TAG_LENGTH);
  } finally {
    await handle.close();
  }
  if (!header.subarray(0, 8).equals(HEADER_MAGIC) || header.readUInt8(8) !== 1 || header.readUInt8(9) !== 1) {
    throw new Error("备份加密文件格式无效或版本不支持");
  }
  const kdfId = header.readUInt8(10);
  const salt = header.subarray(12, 12 + SALT_LENGTH);
  const iv = header.subarray(28, 28 + IV_LENGTH);
  let dataKey;
  if (kdfId === 1) {
    if (!password) {
      throw new Error("该备份使用密码加密，请提供 --password 或 --password-file");
    }
    dataKey = await derivePasswordKey(password, salt);
  } else if (kdfId === 2) {
    if (!key) {
      throw new Error("该备份使用密钥加密，请提供 --key 或 --key-file");
    }
    dataKey = parseKey(key);
  } else {
    throw new Error(`不支持的密钥派生方式：${kdfId}`);
  }
  const ciphertextLength = fileSize - HEADER_LENGTH - TAG_LENGTH;
  const decipher = crypto.createDecipheriv("aes-256-gcm", dataKey, iv);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  const input = ciphertextLength > 0 ? fs.createReadStream(args.input, { start: HEADER_LENGTH, end: fileSize - TAG_LENGTH - 1 }) : Readable.from([]);
  const output = fs.createWriteStream(args.output, { flags: "w", mode: 0o600 });
  try {
    await pipeline(input, decipher, output);
    await fs.promises.chmod(args.output, 0o600);
  } catch (e) {
    output.destroy();
    await fs.promises.rm(args.output, { force: true }).catch(() => undefined);
    throw new Error("备份文件解密失败：密码/密钥错误或文件已损坏");
  }
  console.log(`解密完成：${args.output}`);
}

main().catch(error => {
  console.error(error.message);
  process.exit(1);
});
