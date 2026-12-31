import crypto from "node:crypto";
import fs from "node:fs";
import { decodeCborDeterministic, encodeCborByteStringHeader, encodeCborDeterministic, type CborValue } from "./envelope-cbor.js";

export const COSE_SIGN1_CONTENT_TYPE = "application/vnd.certd.backup-envelope";
export const ENVELOPE_PROTOCOL_DOMAIN = Buffer.from("CERTD-BACKUP-ENVELOPE-V1", "ascii");
export const COSE_ALG_PS256 = -37;
export const COSE_PSS_SALT_LENGTH = 32;

const HEADER_ALG = 1;
const HEADER_CRIT = 2;
const HEADER_CONTENT_TYPE = 3;
const HEADER_KID = 4;

export const CERTD_HEADER_FORMAT_VERSION = "certd.format_version";
export const CERTD_HEADER_INSTANCE_ID = "certd.instance_id";
export const CERTD_HEADER_ENCRYPTION_MODE = "certd.encryption_mode";
export const CERTD_HEADER_PAYLOAD_LENGTH = "certd.payload_length";
export const CERTD_HEADER_CREATED_AT = "certd.created_at";
const CERTD_UNPROTECTED_PUBLIC_KEY = "certd.public_key";

const REQUIRED_CRIT_LABELS = [CERTD_HEADER_FORMAT_VERSION, CERTD_HEADER_INSTANCE_ID, CERTD_HEADER_ENCRYPTION_MODE, CERTD_HEADER_PAYLOAD_LENGTH, CERTD_HEADER_CREATED_AT];
const PROTECTED_LABEL_SET = new Set<CborValue>([HEADER_ALG, HEADER_CRIT, HEADER_CONTENT_TYPE, HEADER_KID, ...REQUIRED_CRIT_LABELS]);
const INSTANCE_ID_PATTERN = /^inst-[0-9a-f]{16}$/;
const MIN_RSA_MODULUS_LENGTH = 2048;
const MAX_RSA_MODULUS_LENGTH = 8192;

export type BackupEnvelopeEncryptionMode = "none" | "password" | "key";

export type CoseProtectedMetadata = {
  formatVersion: 1;
  instanceId: string;
  encryptionMode: BackupEnvelopeEncryptionMode;
  payloadLength: number;
  createdAt: string;
};

export type ParsedCoseSign1 = {
  protectedBytes: Buffer;
  protectedMap: Map<CborValue, CborValue>;
  metadata: CoseProtectedMetadata;
  keyId: string;
  publicKeyPem: string;
  signature: Buffer;
};

function normalizeInteger(value: CborValue, label: string): number {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`${label}必须是安全整数`);
    }
    return value;
  }
  if (typeof value === "bigint") {
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw new Error(`${label}超出安全整数范围`);
    }
    return Number(value);
  }
  throw new Error(`${label}必须是整数`);
}

function validateMetadata(metadata: CoseProtectedMetadata) {
  if (metadata.formatVersion !== 1) {
    throw new Error("备份Envelope版本不受支持");
  }
  if (!INSTANCE_ID_PATTERN.test(metadata.instanceId)) {
    throw new Error("备份Envelope实例ID格式无效");
  }
  if (metadata.encryptionMode !== "none" && metadata.encryptionMode !== "password" && metadata.encryptionMode !== "key") {
    throw new Error("备份Envelope加密模式无效");
  }
  if (!Number.isSafeInteger(metadata.payloadLength) || metadata.payloadLength < 0) {
    throw new Error("备份Envelope Payload长度无效");
  }
  if (typeof metadata.createdAt !== "string" || metadata.createdAt.length === 0 || metadata.createdAt.length > 64 || Number.isNaN(Date.parse(metadata.createdAt))) {
    throw new Error("备份Envelope创建时间无效");
  }
}

function loadRsaPublicKey(publicKeyPem: string, label: string): crypto.KeyObject {
  let key: crypto.KeyObject;
  try {
    key = crypto.createPublicKey(publicKeyPem);
  } catch (e) {
    throw new Error(`${label}格式无效`);
  }
  if (key.asymmetricKeyType !== "rsa") {
    throw new Error(`${label}仅支持RSA`);
  }
  const modulusLength = Number(key.asymmetricKeyDetails?.modulusLength || 0);
  if (modulusLength < MIN_RSA_MODULUS_LENGTH || modulusLength > MAX_RSA_MODULUS_LENGTH) {
    throw new Error(`${label}RSA密钥长度无效`);
  }
  return key;
}

function loadRsaPrivateKey(privateKeyPem: string): crypto.KeyObject {
  let key: crypto.KeyObject;
  try {
    key = crypto.createPrivateKey(privateKeyPem);
  } catch (e) {
    throw new Error("备份Envelope签名私钥格式无效");
  }
  if (key.asymmetricKeyType !== "rsa") {
    throw new Error("备份Envelope签名私钥仅支持RSA");
  }
  const modulusLength = Number(key.asymmetricKeyDetails?.modulusLength || 0);
  if (modulusLength < MIN_RSA_MODULUS_LENGTH || modulusLength > MAX_RSA_MODULUS_LENGTH) {
    throw new Error("备份Envelope签名私钥RSA密钥长度无效");
  }
  return key;
}

export function getCosePublicKeyId(publicKeyPem: string): string {
  const publicKey = loadRsaPublicKey(publicKeyPem, "备份Envelope公钥");
  const der = publicKey.export({ type: "spki", format: "der" });
  return crypto.createHash("sha256").update(der).digest("hex");
}

export function buildProtectedHeaderBytes(metadata: CoseProtectedMetadata, publicKeyPem: string): Buffer {
  validateMetadata(metadata);
  const keyId = Buffer.from(getCosePublicKeyId(publicKeyPem), "hex");
  const header = new Map<CborValue, CborValue>([
    [HEADER_ALG, COSE_ALG_PS256],
    [HEADER_CRIT, REQUIRED_CRIT_LABELS],
    [HEADER_CONTENT_TYPE, COSE_SIGN1_CONTENT_TYPE],
    [HEADER_KID, keyId],
    [CERTD_HEADER_FORMAT_VERSION, metadata.formatVersion],
    [CERTD_HEADER_INSTANCE_ID, metadata.instanceId],
    [CERTD_HEADER_ENCRYPTION_MODE, metadata.encryptionMode],
    [CERTD_HEADER_PAYLOAD_LENGTH, metadata.payloadLength],
    [CERTD_HEADER_CREATED_AT, metadata.createdAt],
  ]);
  return encodeCborDeterministic(header);
}

export function buildPublicKeyUnprotectedHeader(publicKeyPem: string): Map<CborValue, CborValue> {
  const publicKey = loadRsaPublicKey(publicKeyPem, "备份Envelope公钥");
  const jwk = publicKey.export({ format: "jwk" }) as { n?: string; e?: string };
  if (!jwk.n || !jwk.e) {
    throw new Error("备份Envelope公钥导出JWK失败");
  }
  const coseKey = new Map<CborValue, CborValue>([
    [1, 3],
    [-1, Buffer.from(jwk.n, "base64url")],
    [-2, Buffer.from(jwk.e, "base64url")],
  ]);
  return new Map<CborValue, CborValue>([[CERTD_UNPROTECTED_PUBLIC_KEY, coseKey]]);
}

function parseUnprotectedPublicKey(unprotected: Map<CborValue, CborValue>): string {
  if (unprotected.size !== 1 || !unprotected.has(CERTD_UNPROTECTED_PUBLIC_KEY)) {
    throw new Error("备份Envelope未保护Header字段无效");
  }
  const coseKey = unprotected.get(CERTD_UNPROTECTED_PUBLIC_KEY);
  if (!(coseKey instanceof Map) || coseKey.size !== 3) {
    throw new Error("备份Envelope公钥格式无效");
  }
  const kty = coseKey.get(1);
  const modulus = coseKey.get(-1);
  const exponent = coseKey.get(-2);
  if (kty !== 3 || !Buffer.isBuffer(modulus) || !Buffer.isBuffer(exponent) || modulus.length === 0 || exponent.length === 0) {
    throw new Error("备份Envelope公钥仅支持RSA");
  }
  if (coseKey.has(-3) || coseKey.has(-4) || coseKey.has(-5) || coseKey.has(-6) || coseKey.has("oth")) {
    throw new Error("备份Envelope公钥不能包含私钥参数");
  }
  let publicKey: crypto.KeyObject;
  try {
    publicKey = crypto.createPublicKey({
      key: {
        kty: "RSA",
        n: modulus.toString("base64url"),
        e: exponent.toString("base64url"),
      },
      format: "jwk",
    });
  } catch (e) {
    throw new Error("备份Envelope公钥格式无效");
  }
  return loadRsaPublicKey(publicKey.export({ type: "spki", format: "pem" }).toString(), "备份Envelope公钥")
    .export({ type: "spki", format: "pem" })
    .toString();
}

export function parseCoseSign1(coseBytes: Uint8Array): ParsedCoseSign1 {
  const decoded = decodeCborDeterministic(coseBytes);
  if (!Array.isArray(decoded) || decoded.length !== 4) {
    throw new Error("COSE_Sign1结构无效");
  }
  const [protectedValue, unprotectedValue, payloadValue, signatureValue] = decoded;
  if (!Buffer.isBuffer(protectedValue) || !(unprotectedValue instanceof Map) || payloadValue !== null || !Buffer.isBuffer(signatureValue)) {
    throw new Error("COSE_Sign1 Detached Payload结构无效");
  }
  if (signatureValue.length === 0 || signatureValue.length > 2048) {
    throw new Error("COSE_Sign1签名长度无效");
  }
  const protectedMap = decodeCborDeterministic(protectedValue);
  if (!(protectedMap instanceof Map)) {
    throw new Error("COSE_Sign1 Protected Header无效");
  }
  const canonicalProtected = encodeCborDeterministic(protectedMap);
  if (!canonicalProtected.equals(Buffer.from(protectedValue))) {
    throw new Error("COSE_Sign1 Protected Header不是确定性CBOR编码");
  }
  if (protectedMap.size !== PROTECTED_LABEL_SET.size) {
    throw new Error("COSE_Sign1 Protected Header字段数量无效");
  }
  for (const key of protectedMap.keys()) {
    if (!PROTECTED_LABEL_SET.has(key)) {
      throw new Error("COSE_Sign1 Protected Header包含未知字段");
    }
  }
  if (protectedMap.get(HEADER_ALG) !== COSE_ALG_PS256) {
    throw new Error("COSE_Sign1签名算法仅支持PS256");
  }
  const crit = protectedMap.get(HEADER_CRIT);
  if (!Array.isArray(crit) || crit.length !== REQUIRED_CRIT_LABELS.length) {
    throw new Error("COSE_Sign1 crit字段无效");
  }
  for (const label of REQUIRED_CRIT_LABELS) {
    if (!crit.includes(label)) {
      throw new Error("COSE_Sign1 crit缺失必要字段");
    }
  }
  if (protectedMap.get(HEADER_CONTENT_TYPE) !== COSE_SIGN1_CONTENT_TYPE) {
    throw new Error("COSE_Sign1 content-type无效");
  }
  const kid = protectedMap.get(HEADER_KID);
  if (!Buffer.isBuffer(kid) || kid.length !== 32) {
    throw new Error("COSE_Sign1 kid无效");
  }
  const formatVersion = protectedMap.get(CERTD_HEADER_FORMAT_VERSION);
  const instanceId = protectedMap.get(CERTD_HEADER_INSTANCE_ID);
  const encryptionMode = protectedMap.get(CERTD_HEADER_ENCRYPTION_MODE);
  const payloadLength = normalizeInteger(protectedMap.get(CERTD_HEADER_PAYLOAD_LENGTH) as CborValue, "Payload长度");
  const createdAt = protectedMap.get(CERTD_HEADER_CREATED_AT);
  if (typeof instanceId !== "string" || (encryptionMode !== "none" && encryptionMode !== "password" && encryptionMode !== "key") || typeof createdAt !== "string") {
    throw new Error("COSE_Sign1 自定义Header无效");
  }
  const metadata: CoseProtectedMetadata = {
    formatVersion: formatVersion as 1,
    instanceId,
    encryptionMode,
    payloadLength,
    createdAt,
  };
  validateMetadata(metadata);
  const publicKeyPem = parseUnprotectedPublicKey(unprotectedValue);
  const actualKeyId = Buffer.from(getCosePublicKeyId(publicKeyPem), "hex");
  if (actualKeyId.length !== kid.length || !crypto.timingSafeEqual(actualKeyId, kid)) {
    throw new Error("COSE_Sign1公钥指纹与kid不匹配");
  }
  const modulusLength = Number(crypto.createPublicKey(publicKeyPem).asymmetricKeyDetails?.modulusLength || 0);
  const expectedSignatureLength = Math.ceil(modulusLength / 8);
  if (signatureValue.length !== expectedSignatureLength) {
    throw new Error("COSE_Sign1签名长度与公钥不匹配");
  }
  return {
    protectedBytes: Buffer.from(protectedValue),
    protectedMap,
    metadata,
    keyId: actualKeyId.toString("hex"),
    publicKeyPem,
    signature: Buffer.from(signatureValue),
  };
}

export function buildSigStructurePrefix(opts: { protectedBytes: Buffer; externalAad: Buffer; payloadLength: number }): Buffer {
  if (!Number.isSafeInteger(opts.payloadLength) || opts.payloadLength < 0) {
    throw new Error("Payload长度无效");
  }
  return Buffer.concat([
    Buffer.from([0x84]),
    encodeCborDeterministic("Signature1"),
    encodeCborDeterministic(opts.protectedBytes),
    encodeCborDeterministic(opts.externalAad),
    encodeCborByteStringHeader(opts.payloadLength),
  ]);
}

export async function createCoseSign1(opts: { payloadPath: string; payloadStart?: number; metadata: CoseProtectedMetadata; privateKeyPem: string; publicKeyPem: string; externalAad: Buffer }): Promise<Buffer> {
  const protectedBytes = buildProtectedHeaderBytes(opts.metadata, opts.publicKeyPem);
  const prefix = buildSigStructurePrefix({
    protectedBytes,
    externalAad: opts.externalAad,
    payloadLength: opts.metadata.payloadLength,
  });
  const signer = crypto.createSign("sha256");
  signer.update(prefix);
  await streamFileRange(opts.payloadPath, opts.payloadStart || 0, opts.metadata.payloadLength, chunk => {
    signer.update(chunk);
  });
  const privateKey = loadRsaPrivateKey(opts.privateKeyPem);
  const signature = signer.sign({
    key: privateKey,
    padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
    saltLength: COSE_PSS_SALT_LENGTH,
  });
  const unprotected = buildPublicKeyUnprotectedHeader(opts.publicKeyPem);
  return encodeCborDeterministic([protectedBytes, unprotected, null, signature]);
}

export async function verifyCoseSign1(opts: {
  coseBytes: Uint8Array;
  payloadPath: string;
  payloadStart?: number;
  externalAad: Buffer;
  onPayloadChunk?: (chunk: Buffer) => void | Promise<void>;
}): Promise<ParsedCoseSign1> {
  const parsed = parseCoseSign1(opts.coseBytes);
  const prefix = buildSigStructurePrefix({
    protectedBytes: parsed.protectedBytes,
    externalAad: opts.externalAad,
    payloadLength: parsed.metadata.payloadLength,
  });
  const verifier = crypto.createVerify("sha256");
  verifier.update(prefix);
  await streamFileRange(opts.payloadPath, opts.payloadStart || 0, parsed.metadata.payloadLength, async chunk => {
    verifier.update(chunk);
    if (opts.onPayloadChunk) {
      await opts.onPayloadChunk(chunk);
    }
  });
  const publicKey = crypto.createPublicKey(parsed.publicKeyPem);
  const valid = verifier.verify(
    {
      key: publicKey,
      padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
      saltLength: COSE_PSS_SALT_LENGTH,
    },
    parsed.signature
  );
  if (!valid) {
    throw new Error("备份Envelope签名校验失败");
  }
  return parsed;
}

export async function streamFileRange(filePath: string, start: number, length: number, onChunk: (chunk: Buffer) => void | Promise<void>): Promise<void> {
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 0) {
    throw new Error("备份文件读取范围无效");
  }
  if (length === 0) {
    return;
  }
  const handle = await fs.promises.open(filePath, "r");
  try {
    const stat = await handle.stat();
    const end = start + length;
    if (!Number.isSafeInteger(end) || end > stat.size) {
      throw new Error("备份文件不完整或已损坏");
    }
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, length));
    let offset = start;
    let remaining = length;
    while (remaining > 0) {
      const toRead = Math.min(buffer.length, remaining);
      const result = await handle.read(buffer, 0, toRead, offset);
      if (result.bytesRead <= 0) {
        throw new Error("备份文件不完整或已损坏");
      }
      await onChunk(buffer.subarray(0, result.bytesRead));
      offset += result.bytesRead;
      remaining -= result.bytesRead;
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
}
