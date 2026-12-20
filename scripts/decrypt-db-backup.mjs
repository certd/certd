#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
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
      "  node scripts/decrypt-db-backup.mjs --input backup.enc --output backup.dump --private-key-file private.key [--overwrite]\n" +
      "可选 --private-key-passphrase-file <文件>\n" +
      "出于安全考虑，不支持通过命令行参数直接传递私钥或口令"
  );
  process.exit(1);
}

const ALLOWED_VALUE_ARGS = new Set(["input", "output", "private-key-file", "private-key-passphrase-file"]);

function parseArgs(argv) {
  const args = { overwrite: false };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === "--help" || key === "-h") {
      usage();
    }
    if (key === "--overwrite") {
      args.overwrite = true;
      continue;
    }
    if (!key.startsWith("--")) {
      usage();
    }
    const name = key.slice(2);
    if (!ALLOWED_VALUE_ARGS.has(name)) {
      console.error(`不支持的参数：${key}（禁止通过命令行直接传递私钥或口令）`);
      usage();
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      usage();
    }
    args[name] = value;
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
  if (!trimmed.includes("-----BEGIN")) {
    throw new Error("私钥文件内容必须为PEM格式，不能填写文件路径");
  }
  const pem = trimmed;
  const key = crypto.createPrivateKey({ key: pem, passphrase });
  if (key.asymmetricKeyType !== "rsa") {
    throw new Error("仅支持RSA私钥");
  }
  const modulusLength = Number(key.asymmetricKeyDetails?.modulusLength || 0);
  if (modulusLength < 2048) {
    throw new Error("RSA私钥长度不足：至少需要2048位");
  }
  return key;
}

async function canonicalPath(filePath) {
  const absolutePath = path.resolve(filePath);
  try {
    return await fs.promises.realpath(absolutePath);
  } catch (e) {
    const parent = path.dirname(absolutePath);
    try {
      const realParent = await fs.promises.realpath(parent);
      return path.join(realParent, path.basename(absolutePath));
    } catch (innerError) {
      return absolutePath;
    }
  }
}

async function assertSafeOutputPath(inputPath, outputPath, overwrite) {
  const inputCanonical = await canonicalPath(inputPath);
  const outputCanonical = await canonicalPath(outputPath);
  if (inputCanonical === outputCanonical) {
    throw new Error("输入路径和输出路径不能相同，避免破坏原始加密备份");
  }
  const inputStat = await fs.promises.stat(inputPath);
  let outputStat;
  try {
    outputStat = await fs.promises.stat(outputPath);
  } catch (e) {
    if (e.code !== "ENOENT") {
      throw new Error(`无法检查输出路径：${outputPath}`);
    }
  }
  if (outputStat) {
    if (outputStat.dev === inputStat.dev && outputStat.ino === inputStat.ino) {
      throw new Error("输入路径和输出路径不能指向同一个文件");
    }
    if (!overwrite) {
      throw new Error("输出文件已存在，请指定新路径或显式添加 --overwrite");
    }
  }
}

async function publishDecryptedFile(tempOutput, outputPath, overwrite) {
  if (overwrite) {
    await fs.promises.rename(tempOutput, outputPath);
    return;
  }
  try {
    await fs.promises.link(tempOutput, outputPath);
  } catch (e) {
    if (e.code === "EEXIST") {
      throw new Error("输出文件已存在，请指定新路径或显式添加 --overwrite");
    }
    await fs.promises.copyFile(tempOutput, outputPath, fs.constants.COPYFILE_EXCL);
  }
  await fs.promises.rm(tempOutput, { force: true });
}

async function readSecretFile(filePath, label) {
  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile()) {
    throw new Error(`${label}不是普通文件：${filePath}`);
  }
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new Error(`${label}权限过宽，请设置为仅当前用户可读（例如0600）：${filePath}`);
  }
  return await fs.promises.readFile(filePath, "utf8");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args["private-key-file"]) {
    throw new Error("请使用 --private-key-file 指定私钥文件（不支持命令行直接传递私钥）");
  }
  const privateKey = await readSecretFile(args["private-key-file"], "RSA私钥文件");
  let passphrase;
  if (args["private-key-passphrase-file"]) {
    passphrase = (await readSecretFile(args["private-key-passphrase-file"], "私钥口令文件")).replace(/\r?\n$/, "");
  }
  await assertSafeOutputPath(args.input, args.output, args.overwrite);
  const outputCanonical = await canonicalPath(args.output);
  for (const secretFile of [args["private-key-file"], args["private-key-passphrase-file"]].filter(Boolean)) {
    if ((await canonicalPath(secretFile)) === outputCanonical) {
      throw new Error("输出路径不能覆盖私钥或口令文件");
    }
  }
  const handle = await fs.promises.open(args.input, "r");
  try {
    let fileSize;
    let headerFixed;
    let wrappedKey;
    let tag;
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
    if (!dataKey || dataKey.length !== 32) {
      throw new Error("备份文件解密失败：数据密钥长度无效");
    }
    const header = Buffer.concat([headerFixed, wrappedKey]);
    const iv = headerFixed.subarray(16, 16 + IV_LENGTH);
    const ciphertextLength = fileSize - header.length - TAG_LENGTH;
    const decipher = crypto.createDecipheriv("aes-256-gcm", dataKey, iv);
    decipher.setAAD(header);
    decipher.setAuthTag(tag);

    const outputDir = path.dirname(path.resolve(args.output));
    await fs.promises.mkdir(outputDir, { recursive: true });
    const tempDir = await fs.promises.mkdtemp(path.join(outputDir, ".certd-decrypt-"));
    try {
      await fs.promises.chmod(tempDir, 0o700);
      const tempOutput = path.join(tempDir, "decrypted.tmp");
      const input =
        ciphertextLength > 0 ? handle.createReadStream({ start: header.length, end: fileSize - TAG_LENGTH - 1, autoClose: false }) : Readable.from([]);
      const output = fs.createWriteStream(tempOutput, { flags: "wx", mode: 0o600 });
      try {
        await pipeline(input, decipher, output);
      } catch (e) {
        output.destroy();
        throw new Error("备份文件解密失败：私钥错误或文件已损坏");
      }
      await fs.promises.chmod(tempOutput, 0o600);
      await publishDecryptedFile(tempOutput, args.output, args.overwrite);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
  console.log(`解密完成：${args.output}`);
}

main().catch(error => {
  console.error(error.message);
  process.exit(1);
});
