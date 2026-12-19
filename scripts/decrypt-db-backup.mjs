#!/usr/bin/env node
import fs from "node:fs";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const HEADER_MAGIC = Buffer.from("CDBKKEY1", "ascii");
const HEADER_FIXED_LENGTH = 28;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const MAX_WRAPPED_KEY_LENGTH = 16 * 1024;

function usage() {
  console.error(
    "用法:\n" +
      "  node scripts/decrypt-db-backup.mjs --input backup.zip.enc --output backup.zip --private-key-file private.key\n" +
      "  node scripts/decrypt-db-backup.mjs --input backup.zip.enc --output backup.zip --private-key '<PEM私钥>'\n" +
      "可选 --private-key-passphrase-file <文件> 或 --private-key-passphrase <口令>"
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

function loadPrivateKey(value, passphrase) {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error("RSA私钥不能为空");
  }
  const pem = trimmed.includes("-----BEGIN") ? trimmed : fs.readFileSync(trimmed, "utf8");
  const key = crypto.createPrivateKey({ key: pem, passphrase });
  if (key.asymmetricKeyType !== "rsa") {
    throw new Error("仅支持RSA私钥");
  }
  return key;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let privateKey = args["private-key"];
  if (args["private-key-file"]) {
    privateKey = fs.readFileSync(args["private-key-file"], "utf8");
  }
  if (!privateKey) {
    throw new Error("请提供 --private-key-file 或 --private-key");
  }
  let passphrase = args["private-key-passphrase"];
  if (args["private-key-passphrase-file"]) {
    passphrase = fs.readFileSync(args["private-key-passphrase-file"], "utf8").replace(/\r?\n$/, "");
  }
  const handle = await fs.promises.open(args.input, "r");
  let fileSize;
  let headerFixed;
  let wrappedKey;
  let tag;
  try {
    const stat = await handle.stat();
    fileSize = stat.size;
    if (fileSize < HEADER_FIXED_LENGTH + TAG_LENGTH) {
      throw new Error("备份加密文件长度无效，可能已被截断");
    }
    headerFixed = Buffer.alloc(HEADER_FIXED_LENGTH);
    await readExact(handle, headerFixed, HEADER_FIXED_LENGTH, 0);
    if (!headerFixed.subarray(0, 8).equals(HEADER_MAGIC) || headerFixed.readUInt8(8) !== 1 || headerFixed.readUInt8(9) !== 1 || headerFixed.readUInt8(10) !== 1) {
      throw new Error("备份加密文件格式无效或版本不支持");
    }
    const wrappedKeyLength = headerFixed.readUInt32LE(12);
    if (wrappedKeyLength <= 0 || wrappedKeyLength > MAX_WRAPPED_KEY_LENGTH) {
      throw new Error("备份加密文件头损坏：封装密钥长度无效");
    }
    const headerLength = HEADER_FIXED_LENGTH + wrappedKeyLength;
    if (fileSize < headerLength + TAG_LENGTH) {
      throw new Error("备份加密文件已截断");
    }
    wrappedKey = Buffer.alloc(wrappedKeyLength);
    await readExact(handle, wrappedKey, wrappedKeyLength, HEADER_FIXED_LENGTH);
    tag = Buffer.alloc(TAG_LENGTH);
    await readExact(handle, tag, TAG_LENGTH, fileSize - TAG_LENGTH);
  } finally {
    await handle.close();
  }
  const key = loadPrivateKey(privateKey, passphrase);
  let dataKey;
  try {
    dataKey = crypto.privateDecrypt(
      { key, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
      wrappedKey
    );
  } catch (e) {
    throw new Error("备份文件解密失败：私钥不匹配或文件已损坏");
  }
  const header = Buffer.concat([headerFixed, wrappedKey]);
  const iv = headerFixed.subarray(16, 16 + IV_LENGTH);
  const ciphertextLength = fileSize - header.length - TAG_LENGTH;
  const decipher = crypto.createDecipheriv("aes-256-gcm", dataKey, iv);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  const input = ciphertextLength > 0 ? fs.createReadStream(args.input, { start: header.length, end: fileSize - TAG_LENGTH - 1 }) : Readable.from([]);
  const output = fs.createWriteStream(args.output, { flags: "w", mode: 0o600 });
  try {
    await pipeline(input, decipher, output);
    await fs.promises.chmod(args.output, 0o600);
  } catch (e) {
    output.destroy();
    await fs.promises.rm(args.output, { force: true }).catch(() => undefined);
    throw new Error("备份文件解密失败：私钥错误或文件已损坏");
  }
  console.log(`解密完成：${args.output}`);
}

main().catch(error => {
  console.error(error.message);
  process.exit(1);
});
