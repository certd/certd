import crypto from "crypto";
import { Buffer } from "buffer";

export type Sm4Mode = "cbc" | "ecb" | "ctr" | "gcm";

export type Sm4EncryptOptions = {
  key: Buffer;
  data: Buffer | string;
  mode?: Sm4Mode;
  iv?: Buffer;
  aad?: Buffer | string;
  padding?: boolean;
};

export type Sm4EncryptResult = {
  mode: Sm4Mode;
  data: Buffer;
  iv?: Buffer;
  authTag?: Buffer;
};

export type Sm4DecryptOptions = {
  key: Buffer;
  encrypted: Buffer;
  mode?: Sm4Mode;
  iv?: Buffer;
  aad?: Buffer | string;
  authTag?: Buffer;
  padding?: boolean;
};

function assertSm3Available() {
  if (!crypto.getHashes().includes("sm3")) {
    throw new Error("当前运行环境Node不支持SM3");
  }
}

function assertSm4Available(mode: Sm4Mode) {
  const cipherName = `sm4-${mode}`;
  if (!crypto.getCiphers().includes(cipherName)) {
    throw new Error(`当前运行环境Node不支持${cipherName.toUpperCase()}`);
  }
}

function toBuffer(value: Buffer | string): Buffer {
  if (Buffer.isBuffer(value)) {
    return value;
  }
  return Buffer.from(value, "utf8");
}

function assertSm4Key(key: Buffer) {
  if (!Buffer.isBuffer(key) || key.length !== 16) {
    throw new Error("SM4密钥必须为16字节");
  }
}

function resolveSm4Iv(mode: Sm4Mode, iv?: Buffer): Buffer | undefined {
  if (mode === "ecb") {
    return undefined;
  }
  const expectedLength = mode === "gcm" ? 12 : 16;
  if (iv == null) {
    return crypto.randomBytes(expectedLength);
  }
  if (!Buffer.isBuffer(iv) || iv.length !== expectedLength) {
    throw new Error(`SM4-${mode.toUpperCase()}的IV必须为${expectedLength}字节`);
  }
  return iv;
}

export function sm3Digest(data: Buffer | string): Buffer {
  assertSm3Available();
  return crypto.createHash("sm3").update(toBuffer(data)).digest();
}

export function sm3Hmac(key: Buffer | string, data: Buffer | string): Buffer {
  assertSm3Available();
  return crypto.createHmac("sm3", toBuffer(key)).update(toBuffer(data)).digest();
}

export function generateSm4Key(): Buffer {
  return crypto.randomBytes(16);
}

export function sm4Encrypt(opts: Sm4EncryptOptions): Sm4EncryptResult {
  const mode = opts.mode || "cbc";
  assertSm4Available(mode);
  assertSm4Key(opts.key);
  const iv = resolveSm4Iv(mode, opts.iv);
  const cipher: any = crypto.createCipheriv(`sm4-${mode}`, opts.key, iv ?? null);
  if (opts.padding === false) {
    cipher.setAutoPadding(false);
  }
  if (mode === "gcm" && opts.aad != null) {
    cipher.setAAD(toBuffer(opts.aad));
  }
  const data = Buffer.concat([cipher.update(toBuffer(opts.data)), cipher.final()]);
  const result: Sm4EncryptResult = { mode, data, iv };
  if (mode === "gcm") {
    result.authTag = cipher.getAuthTag();
  }
  return result;
}

export function sm4Decrypt(opts: Sm4DecryptOptions): Buffer {
  const mode = opts.mode || "cbc";
  assertSm4Available(mode);
  assertSm4Key(opts.key);
  if (mode === "ecb") {
    if (opts.iv != null) {
      throw new Error("SM4-ECB不需要IV");
    }
  } else if (opts.iv == null) {
    throw new Error(`SM4-${mode.toUpperCase()}解密必须提供IV`);
  }
  if (mode === "gcm") {
    if (!opts.authTag || opts.authTag.length !== 16) {
      throw new Error("SM4-GCM解密必须提供16字节authTag");
    }
  }
  const decipher: any = crypto.createDecipheriv(`sm4-${mode}`, opts.key, opts.iv || null);
  if (opts.padding === false) {
    decipher.setAutoPadding(false);
  }
  if (mode === "gcm") {
    if (opts.aad != null) {
      decipher.setAAD(toBuffer(opts.aad));
    }
    decipher.setAuthTag(opts.authTag);
  }
  return Buffer.concat([decipher.update(opts.encrypted), decipher.final()]);
}
