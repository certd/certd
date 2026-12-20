import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ILogger } from "@certd/basic";
import { hashFile } from "./hash.js";

const HEADER_MAGIC = Buffer.from("CDBKKEY1", "ascii");
const FORMAT_VERSION = 1;
const CIPHER_AES_256_GCM = 1;
const KEY_ALG_RSA_OAEP_SHA256 = 1;
const HEADER_FIXED_LENGTH = 28;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const MAX_WRAPPED_KEY_LENGTH = 16 * 1024;
const MIN_RSA_MODULUS_LENGTH = 2048;

function readPemOrFile(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label}不能为空`);
  }
  if (trimmed.includes("-----BEGIN")) {
    return trimmed;
  }
  try {
    return fs.readFileSync(path.resolve(trimmed), "utf8");
  } catch (e) {
    throw new Error(`${label}文件不存在或无法读取：${trimmed}`);
  }
}

export function loadBackupPublicKey(publicKey: string): crypto.KeyObject {
  const pem = readPemOrFile(publicKey, "RSA公钥");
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
    throw new Error("RSA公钥格式无效，请提供PEM格式RSA公钥或证书文件");
  }
  if (key.asymmetricKeyType !== "rsa") {
    throw new Error("不支持的公钥类型：仅支持RSA公钥");
  }
  const modulusLength = Number(key.asymmetricKeyDetails?.modulusLength || 0);
  if (modulusLength < MIN_RSA_MODULUS_LENGTH) {
    throw new Error(`RSA公钥长度不足：至少需要${MIN_RSA_MODULUS_LENGTH}位`);
  }
  return key;
}

export function loadBackupPrivateKey(privateKey: string, passphrase?: string): crypto.KeyObject {
  const pem = readPemOrFile(privateKey, "RSA私钥");
  let key: crypto.KeyObject;
  try {
    key = crypto.createPrivateKey({
      key: pem,
      passphrase,
    });
  } catch (e) {
    throw new Error("RSA私钥格式无效、密码错误或无法读取");
  }
  if (key.asymmetricKeyType !== "rsa") {
    throw new Error("不支持的私钥类型：仅支持RSA私钥");
  }
  const modulusLength = Number(key.asymmetricKeyDetails?.modulusLength || 0);
  if (modulusLength < MIN_RSA_MODULUS_LENGTH) {
    throw new Error(`RSA私钥长度不足：至少需要${MIN_RSA_MODULUS_LENGTH}位`);
  }
  return key;
}

export async function generateBackupRsaKeyPair(keySize: number, passphrase?: string): Promise<{ publicKey: string; privateKey: string }> {
  if (![2048, 3072, 4096].includes(keySize)) {
    throw new Error("RSA密钥长度仅支持2048、3072或4096位");
  }
  return await new Promise((resolve, reject) => {
    const privateKeyEncoding: { type: "pkcs8"; format: "pem"; cipher?: string; passphrase?: string } = {
      type: "pkcs8",
      format: "pem",
    };
    if (passphrase) {
      privateKeyEncoding.cipher = "aes-256-cbc";
      privateKeyEncoding.passphrase = passphrase;
    }
    crypto.generateKeyPair(
      "rsa",
      {
        modulusLength: keySize,
        publicKeyEncoding: {
          type: "spki",
          format: "pem",
        },
        privateKeyEncoding,
      },
      (error, publicKey, privateKey) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ publicKey, privateKey });
      }
    );
  });
}

export function verifyBackupRsaKeyPair(publicKey: string, privateKey: string, passphrase?: string): boolean {
  const publicKeyObject = loadBackupPublicKey(publicKey);
  const privateKeyObject = loadBackupPrivateKey(privateKey, passphrase);
  const derivedPublicKey = crypto.createPublicKey(privateKeyObject);
  const givenDer = publicKeyObject.export({ type: "spki", format: "der" });
  const derivedDer = derivedPublicKey.export({ type: "spki", format: "der" });
  return Buffer.from(givenDer).equals(Buffer.from(derivedDer));
}

export async function encryptBackupArchive(opts: {
  inputPath: string;
  outputPath: string;
  publicKey: string;
  logger?: ILogger;
  signal?: AbortSignal;
}): Promise<{ size: number; sha256: string; algorithm: "rsa-oaep-sha256+aes-256-gcm" }> {
  const { inputPath, outputPath, publicKey, logger, signal } = opts;
  if (signal?.aborted) {
    throw new Error("数据库备份已取消");
  }
  if ((await canonicalPath(inputPath)) === (await canonicalPath(outputPath))) {
    throw new Error("输入路径和输出路径不能相同，避免覆盖原始备份文件");
  }
  const key = loadBackupPublicKey(publicKey);
  const dataKey = crypto.randomBytes(32);
  const iv = crypto.randomBytes(IV_LENGTH);
  const wrappedKey = crypto.publicEncrypt(
    {
      key,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    dataKey
  );
  if (wrappedKey.length > MAX_WRAPPED_KEY_LENGTH) {
    throw new Error("RSA加密密钥长度异常");
  }
  const headerFixed = Buffer.alloc(HEADER_FIXED_LENGTH);
  HEADER_MAGIC.copy(headerFixed, 0);
  headerFixed.writeUInt8(FORMAT_VERSION, 8);
  headerFixed.writeUInt8(CIPHER_AES_256_GCM, 9);
  headerFixed.writeUInt8(KEY_ALG_RSA_OAEP_SHA256, 10);
  headerFixed.writeUInt8(0, 11);
  headerFixed.writeUInt32LE(wrappedKey.length, 12);
  iv.copy(headerFixed, 16);
  const header = Buffer.concat([headerFixed, wrappedKey]);

  const inputHandle = await fs.promises.open(inputPath, "r");
  const output = fs.createWriteStream(outputPath, { flags: "wx", mode: 0o600 });
  let created = false;
  output.on("open", () => {
    created = true;
  });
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
    const source = inputHandle.createReadStream({ autoClose: false });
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
    if (created) {
      await fs.promises.rm(outputPath, { force: true }).catch(() => undefined);
    }
    if (signal?.aborted) {
      throw new Error("数据库备份已取消");
    }
    throw e;
  } finally {
    await inputHandle.close().catch(() => undefined);
  }
  const stat = await fs.promises.stat(outputPath);
  if (!stat.isFile() || stat.size <= header.length + TAG_LENGTH) {
    await fs.promises.rm(outputPath, { force: true }).catch(() => undefined);
    throw new Error("加密后的备份文件为空");
  }
  const hash = await hashFile(outputPath);
  logger?.info("备份文件已使用RSA-OAEP公钥封装 + AES-256-GCM认证加密");
  return { size: stat.size, sha256: hash.sha256, algorithm: "rsa-oaep-sha256+aes-256-gcm" };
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
  privateKey: string;
  privateKeyPassphrase?: string;
  signal?: AbortSignal;
  overwrite?: boolean;
}): Promise<{ algorithm: "rsa-oaep-sha256+aes-256-gcm" }> {
  const { inputPath, outputPath, privateKey, privateKeyPassphrase, signal, overwrite } = opts;
  await assertSafeOutputPath(inputPath, outputPath, overwrite === true);
  const handle = await fs.promises.open(inputPath, "r");
  try {
    let fileSize: number;
    let headerFixed: Buffer;
    let wrappedKey: Buffer;
    let tag: Buffer;
    const stat = await handle.stat();
    fileSize = stat.size;
    if (fileSize < HEADER_FIXED_LENGTH + TAG_LENGTH) {
      throw new Error("备份加密文件长度无效，可能已被截断");
    }
    headerFixed = Buffer.alloc(HEADER_FIXED_LENGTH);
    await readExact(handle, headerFixed, HEADER_FIXED_LENGTH, 0);
    if (!headerFixed.subarray(0, 8).equals(HEADER_MAGIC)) {
      throw new Error("备份加密文件格式无效");
    }
    if (headerFixed.readUInt8(8) !== FORMAT_VERSION) {
      throw new Error("不支持的备份加密格式版本");
    }
    if (headerFixed.readUInt8(9) !== CIPHER_AES_256_GCM || headerFixed.readUInt8(10) !== KEY_ALG_RSA_OAEP_SHA256) {
      throw new Error("不支持的备份加密算法");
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

    const header = Buffer.concat([headerFixed, wrappedKey]);
    const key = loadBackupPrivateKey(privateKey, privateKeyPassphrase);
    let dataKey: Buffer;
    try {
      dataKey = crypto.privateDecrypt(
        {
          key,
          padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: "sha256",
        },
        wrappedKey
      );
    } catch (e) {
      throw new Error("备份文件解密失败：私钥不匹配或文件已损坏");
    }
    if (dataKey.length !== 32) {
      throw new Error("备份文件解密失败：数据密钥长度无效");
    }
    const iv = headerFixed.subarray(16, 16 + IV_LENGTH);
    const ciphertextLength = fileSize - header.length - TAG_LENGTH;
    const decipher = crypto.createDecipheriv("aes-256-gcm", dataKey, iv);
    decipher.setAAD(header);
    decipher.setAuthTag(tag);

    const outputDir = path.dirname(path.resolve(outputPath));
    await fs.promises.mkdir(outputDir, { recursive: true });
    const tempDir = await fs.promises.mkdtemp(path.join(outputDir, ".certd-decrypt-"));
    try {
      await fs.promises.chmod(tempDir, 0o700);
      const tempOutput = path.join(tempDir, "decrypted.tmp");
      const input =
        ciphertextLength > 0 ? handle.createReadStream({ start: header.length, end: fileSize - TAG_LENGTH - 1, autoClose: false }) : Readable.from([]);
      const output = fs.createWriteStream(tempOutput, { flags: "wx", mode: 0o600 });
      try {
        if (signal) {
          await pipeline(input, decipher, output, { signal });
        } else {
          await pipeline(input, decipher, output);
        }
      } catch (e) {
        output.destroy();
        if (signal?.aborted) {
          throw new Error("数据库备份解密已取消");
        }
        throw new Error("备份文件解密失败：私钥错误或文件已损坏");
      }
      await fs.promises.chmod(tempOutput, 0o600);
      await publishDecryptedFile(tempOutput, outputPath, overwrite === true);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
    return { algorithm: "rsa-oaep-sha256+aes-256-gcm" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function canonicalPath(filePath: string): Promise<string> {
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

async function assertSafeOutputPath(inputPath: string, outputPath: string, overwrite: boolean) {
  const inputCanonical = await canonicalPath(inputPath);
  const outputCanonical = await canonicalPath(outputPath);
  if (inputCanonical === outputCanonical) {
    throw new Error("输入路径和输出路径不能相同，避免破坏原始加密备份");
  }
  const inputStat = await fs.promises.stat(inputPath);
  let outputStat: fs.Stats | undefined;
  try {
    outputStat = await fs.promises.stat(outputPath);
  } catch (e) {
    if ((e as any)?.code !== "ENOENT") {
      throw new Error(`无法检查输出路径：${outputPath}`);
    }
  }
  if (outputStat) {
    if (outputStat.dev === inputStat.dev && outputStat.ino === inputStat.ino) {
      throw new Error("输入路径和输出路径不能指向同一个文件");
    }
    if (!overwrite) {
      throw new Error("输出文件已存在，请指定新路径或显式允许覆盖");
    }
  }
}

async function publishDecryptedFile(tempOutput: string, outputPath: string, overwrite: boolean) {
  if (overwrite) {
    await fs.promises.rename(tempOutput, outputPath);
    return;
  }
  try {
    await fs.promises.link(tempOutput, outputPath);
  } catch (e) {
    if ((e as any)?.code === "EEXIST") {
      throw new Error("输出文件已存在，请指定新路径或显式允许覆盖");
    }
    // Windows 或特殊文件系统不支持硬链接时，使用排他复制避免覆盖
    await fs.promises.copyFile(tempOutput, outputPath, fs.constants.COPYFILE_EXCL);
  }
  await fs.promises.rm(tempOutput, { force: true });
}
