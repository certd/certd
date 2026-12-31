import crypto from "node:crypto";
import fs from "node:fs";
import type { BackupSigningKey } from "./signing.js";

export type CborValue = null | boolean | number | bigint | string | Buffer | CborValue[] | Map<CborValue, CborValue>;

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_UINT64 = 0xffffffffffffffffn;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function encodeHead(major: number, value: bigint): Buffer {
  if (value < 0n || value > MAX_UINT64) {
    throw new Error("CBOR整数超出uint64范围");
  }
  const base = major << 5;
  if (value < 24n) {
    return Buffer.from([base | Number(value)]);
  }
  if (value <= 0xffn) {
    return Buffer.from([base | 24, Number(value)]);
  }
  if (value <= 0xffffn) {
    const buffer = Buffer.alloc(3);
    buffer[0] = base | 25;
    buffer.writeUInt16BE(Number(value), 1);
    return buffer;
  }
  if (value <= 0xffffffffn) {
    const buffer = Buffer.alloc(5);
    buffer[0] = base | 26;
    buffer.writeUInt32BE(Number(value), 1);
    return buffer;
  }
  const buffer = Buffer.alloc(9);
  buffer[0] = base | 27;
  buffer.writeBigUInt64BE(value, 1);
  return buffer;
}

function toIntegerBigInt(value: number | bigint): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  if (!Number.isSafeInteger(value)) {
    throw new Error("CBOR整数必须是安全整数");
  }
  return BigInt(value);
}

// RFC 8949 §4.2.1 Core Deterministic Encoding: map keys are ordered by bytewise lexicographic comparison of their deterministic encodings.
function encodeMapKey(key: CborValue): { key: CborValue; encoded: Buffer } {
  if (typeof key !== "string" && typeof key !== "number" && typeof key !== "bigint") {
    throw new Error("CBOR map key类型不支持");
  }
  return { key, encoded: encodeCborValue(key) };
}

function encodeCborValue(value: CborValue): Buffer {
  if (value === null) {
    return Buffer.from([0xf6]);
  }
  if (value === true) {
    return Buffer.from([0xf5]);
  }
  if (value === false) {
    return Buffer.from([0xf4]);
  }
  if (typeof value === "number" || typeof value === "bigint") {
    const integer = toIntegerBigInt(value);
    if (integer >= 0n) {
      return encodeHead(0, integer);
    }
    return encodeHead(1, -1n - integer);
  }
  if (typeof value === "string") {
    const bytes = Buffer.from(textEncoder.encode(value));
    return Buffer.concat([encodeHead(3, BigInt(bytes.length)), bytes]);
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
    return Buffer.concat([encodeHead(2, BigInt(bytes.length)), bytes]);
  }
  if (Array.isArray(value)) {
    const items = value.map(encodeCborValue);
    return Buffer.concat([encodeHead(4, BigInt(items.length)), ...items]);
  }
  if (value instanceof Map) {
    const entries = Array.from(value.entries()).map(([key, item]) => {
      const encodedKey = encodeMapKey(key);
      return {
        encodedKey: encodedKey.encoded,
        encodedValue: encodeCborValue(item),
      };
    });
    entries.sort((left, right) => Buffer.compare(left.encodedKey, right.encodedKey));
    for (let index = 1; index < entries.length; index++) {
      if (entries[index - 1].encodedKey.equals(entries[index].encodedKey)) {
        throw new Error("CBOR map包含重复key");
      }
    }
    return Buffer.concat([encodeHead(5, BigInt(entries.length)), ...entries.flatMap(entry => [entry.encodedKey, entry.encodedValue])]);
  }
  throw new Error("CBOR值类型不支持");
}

export function encodeCborDeterministic(value: CborValue): Buffer {
  return encodeCborValue(value);
}

export function encodeCborByteStringHeader(length: number | bigint): Buffer {
  const integer = toIntegerBigInt(length);
  if (integer < 0n) {
    throw new Error("CBOR字节串长度不能为负数");
  }
  return encodeHead(2, integer);
}

type DecodeState = {
  buffer: Buffer;
  offset: number;
  depth: number;
  remainingItems: number;
};

const MAX_DEPTH = 16;
const MAX_ITEMS = 1024;

function readArgument(state: DecodeState, initialByte: number): bigint {
  const additional = initialByte & 0x1f;
  if (additional < 24) {
    return BigInt(additional);
  }
  if (additional === 24) {
    if (state.offset + 1 > state.buffer.length) {
      throw new Error("CBOR数据不完整");
    }
    const value = state.buffer.readUInt8(state.offset);
    state.offset += 1;
    if (value < 24) {
      throw new Error("CBOR整数未使用最短编码");
    }
    return BigInt(value);
  }
  if (additional === 25) {
    if (state.offset + 2 > state.buffer.length) {
      throw new Error("CBOR数据不完整");
    }
    const value = state.buffer.readUInt16BE(state.offset);
    state.offset += 2;
    if (value <= 0xff) {
      throw new Error("CBOR整数未使用最短编码");
    }
    return BigInt(value);
  }
  if (additional === 26) {
    if (state.offset + 4 > state.buffer.length) {
      throw new Error("CBOR数据不完整");
    }
    const value = state.buffer.readUInt32BE(state.offset);
    state.offset += 4;
    if (value <= 0xffff) {
      throw new Error("CBOR整数未使用最短编码");
    }
    return BigInt(value);
  }
  if (additional === 27) {
    if (state.offset + 8 > state.buffer.length) {
      throw new Error("CBOR数据不完整");
    }
    const value = state.buffer.readBigUInt64BE(state.offset);
    state.offset += 8;
    if (value <= 0xffffffffn) {
      throw new Error("CBOR整数未使用最短编码");
    }
    return value;
  }
  throw new Error("CBOR不支持不定长、保留或浮点编码");
}

function readLength(state: DecodeState, initialByte: number): number {
  const length = readArgument(state, initialByte);
  if (length > MAX_SAFE_BIGINT) {
    throw new Error("CBOR长度超出安全整数范围");
  }
  return Number(length);
}

function toDecodedInteger(value: bigint): number | bigint {
  if (value <= MAX_SAFE_BIGINT && value >= MIN_SAFE_BIGINT) {
    return Number(value);
  }
  return value;
}

function decodeCborValue(state: DecodeState): CborValue {
  if (state.depth > MAX_DEPTH) {
    throw new Error("CBOR嵌套层级超过限制");
  }
  if (state.remainingItems <= 0) {
    throw new Error("CBOR元素数量超过限制");
  }
  state.remainingItems -= 1;
  if (state.offset >= state.buffer.length) {
    throw new Error("CBOR数据不完整");
  }
  const initialByte = state.buffer[state.offset];
  state.offset += 1;
  const major = initialByte >> 5;
  if (major === 0) {
    return toDecodedInteger(readArgument(state, initialByte));
  }
  if (major === 1) {
    const argument = readArgument(state, initialByte);
    if (argument > MAX_UINT64) {
      throw new Error("CBOR负整数超出范围");
    }
    return toDecodedInteger(-1n - argument);
  }
  if (major === 2) {
    const length = readLength(state, initialByte);
    if (state.offset + length > state.buffer.length) {
      throw new Error("CBOR字节串不完整");
    }
    const value = Buffer.from(state.buffer.subarray(state.offset, state.offset + length));
    state.offset += length;
    return value;
  }
  if (major === 3) {
    const length = readLength(state, initialByte);
    if (state.offset + length > state.buffer.length) {
      throw new Error("CBOR文本串不完整");
    }
    const bytes = state.buffer.subarray(state.offset, state.offset + length);
    state.offset += length;
    try {
      return textDecoder.decode(bytes);
    } catch (e) {
      throw new Error("CBOR文本串UTF-8编码无效");
    }
  }
  if (major === 4) {
    const length = readLength(state, initialByte);
    state.depth += 1;
    const values: CborValue[] = [];
    for (let index = 0; index < length; index++) {
      values.push(decodeCborValue(state));
    }
    state.depth -= 1;
    return values;
  }
  if (major === 5) {
    const length = readLength(state, initialByte);
    state.depth += 1;
    const map = new Map<CborValue, CborValue>();
    let previousKeyEncoding: Buffer | null = null;
    for (let index = 0; index < length; index++) {
      const keyStart = state.offset;
      const key = decodeCborValue(state);
      if (typeof key !== "string" && typeof key !== "number" && typeof key !== "bigint") {
        throw new Error("CBOR map key类型不支持");
      }
      const encodedKey = state.buffer.subarray(keyStart, state.offset);
      // RFC 8949 §4.2.1 Core Deterministic Encoding key ordering check.
      if (previousKeyEncoding && Buffer.compare(previousKeyEncoding, encodedKey) >= 0) {
        throw new Error("CBOR map key未按确定性规则排序或存在重复");
      }
      previousKeyEncoding = encodedKey;
      const value = decodeCborValue(state);
      map.set(key, value);
    }
    state.depth -= 1;
    return map;
  }
  if (major === 7) {
    const additional = initialByte & 0x1f;
    if (additional === 20) {
      return false;
    }
    if (additional === 21) {
      return true;
    }
    if (additional === 22) {
      return null;
    }
    throw new Error("CBOR不支持的简单值或浮点编码");
  }
  throw new Error("CBOR不支持的major type");
}

export function decodeCborDeterministic(data: Uint8Array): CborValue {
  const state: DecodeState = {
    buffer: Buffer.isBuffer(data) ? data : Buffer.from(data),
    offset: 0,
    depth: 0,
    remainingItems: MAX_ITEMS,
  };
  const value = decodeCborValue(state);
  if (state.offset !== state.buffer.length) {
    throw new Error("CBOR包含尾随数据");
  }
  return value;
}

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

function throwIfAborted(signal?: AbortSignal) {
  if (!signal?.aborted) {
    return;
  }
  const reason = signal.reason as any;
  if (reason instanceof Error) {
    throw reason;
  }
  const message = reason && typeof reason === "object" && "message" in reason ? String(reason.message) : "备份操作已取消";
  const error = new Error(message);
  if (reason && typeof reason === "object" && "name" in reason) {
    error.name = String(reason.name);
  }
  throw error;
}

type FileStatFingerprint = {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
};

function createFileStatFingerprint(stat: fs.Stats): FileStatFingerprint {
  return {
    dev: Number(stat.dev),
    ino: Number(stat.ino),
    size: Number(stat.size),
    mtimeMs: Number(stat.mtimeMs),
    ctimeMs: Number(stat.ctimeMs),
  };
}

function isSameFileStatFingerprint(left: FileStatFingerprint, right: FileStatFingerprint) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

async function assertFileStatUnchanged(filePath: string, expected: FileStatFingerprint) {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(filePath);
  } catch (e: any) {
    throw new Error(`备份文件在校验过程中不可访问：${e?.message || e}`);
  }
  if (!isSameFileStatFingerprint(expected, createFileStatFingerprint(stat))) {
    throw new Error("备份文件在校验过程中被修改，请重新校验");
  }
}

export async function verifyCoseSign1(opts: {
  coseBytes: Uint8Array;
  payloadPath: string;
  payloadStart?: number;
  externalAad: Buffer;
  onPayloadChunk?: (chunk: Buffer) => void | Promise<void>;
  signal?: AbortSignal;
}): Promise<ParsedCoseSign1> {
  throwIfAborted(opts.signal);
  const parsed = parseCoseSign1(opts.coseBytes);
  const prefix = buildSigStructurePrefix({
    protectedBytes: parsed.protectedBytes,
    externalAad: opts.externalAad,
    payloadLength: parsed.metadata.payloadLength,
  });
  const verifier = crypto.createVerify("sha256");
  verifier.update(prefix);
  await streamFileRange(
    opts.payloadPath,
    opts.payloadStart || 0,
    parsed.metadata.payloadLength,
    async chunk => {
      verifier.update(chunk);
      if (opts.onPayloadChunk) {
        await opts.onPayloadChunk(chunk);
      }
    },
    opts.signal
  );
  throwIfAborted(opts.signal);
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

export async function streamFileRange(filePath: string, start: number, length: number, onChunk: (chunk: Buffer) => void | Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 0) {
    throw new Error("备份文件读取范围无效");
  }
  throwIfAborted(signal);
  if (length === 0) {
    return;
  }
  const handle = await fs.promises.open(filePath, "r");
  try {
    throwIfAborted(signal);
    const stat = await handle.stat();
    const end = start + length;
    if (!Number.isSafeInteger(end) || end > stat.size) {
      throw new Error("备份文件不完整或已损坏");
    }
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, length));
    let offset = start;
    let remaining = length;
    while (remaining > 0) {
      throwIfAborted(signal);
      const toRead = Math.min(buffer.length, remaining);
      const result = await handle.read(buffer, 0, toRead, offset);
      if (result.bytesRead <= 0) {
        throw new Error("备份文件不完整或已损坏");
      }
      throwIfAborted(signal);
      await onChunk(buffer.subarray(0, result.bytesRead));
      offset += result.bytesRead;
      remaining -= result.bytesRead;
      throwIfAborted(signal);
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export const BACKUP_ENVELOPE_MAGIC = Buffer.from("CDBKENV1", "ascii");
export const BACKUP_ENVELOPE_FOOTER_MAGIC = Buffer.from("CDBKEND1", "ascii");
export const BACKUP_ENVELOPE_VERSION = 1;
export const BACKUP_ENVELOPE_HEADER_LENGTH = 18;
export const BACKUP_ENVELOPE_FOOTER_LENGTH = 8;
export const BACKUP_ENVELOPE_DEFAULT_MAX_PAYLOAD_BYTES = 64 * 1024 * 1024 * 1024;
export const BACKUP_ENVELOPE_DEFAULT_MAX_COSE_BYTES = 64 * 1024;

export type BackupEnvelopeLimits = {
  maxPayloadBytes?: number;
  maxCoseBytes?: number;
};

export type BackupEnvelopeSigner = (opts: { inputPath: string; outputPath: string; encryptionMode: BackupEnvelopeEncryptionMode; createdAt?: string }) => Promise<unknown>;

export type BackupEnvelopeCreateOptions = {
  inputPath: string;
  outputPath: string;
  signingKey: BackupSigningKey;
  encryptionMode: BackupEnvelopeEncryptionMode;
  instanceId?: string;
  createdAt?: string;
  limits?: BackupEnvelopeLimits;
};

export type BackupEnvelopeInfo = {
  format: "envelope";
  version: number;
  payloadLength: number;
  coseLength: number;
  encryptionMode: BackupEnvelopeEncryptionMode;
  instanceId: string;
  createdAt: string;
  keyId: string;
  publicKeyPem: string;
  signatureAlgorithm: "PS256";
};

export type BackupEnvelopeVerification = {
  valid: boolean;
  verified: boolean;
  payloadVerified: boolean;
  info?: BackupEnvelopeInfo;
  reason?: string;
};

type ParsedEnvelopeInternal = {
  filePath: string;
  headerBytes: Buffer;
  payloadLength: number;
  coseBytes: Buffer;
  parsed: ParsedCoseSign1;
  info: BackupEnvelopeInfo;
  fileFingerprint: FileStatFingerprint;
};

function resolveLimits(limits?: BackupEnvelopeLimits) {
  const maxPayloadBytes = limits?.maxPayloadBytes ?? BACKUP_ENVELOPE_DEFAULT_MAX_PAYLOAD_BYTES;
  const maxCoseBytes = limits?.maxCoseBytes ?? BACKUP_ENVELOPE_DEFAULT_MAX_COSE_BYTES;
  if (!Number.isSafeInteger(maxPayloadBytes) || maxPayloadBytes <= 0) {
    throw new Error("备份Envelope最大Payload长度限制无效");
  }
  if (!Number.isSafeInteger(maxCoseBytes) || maxCoseBytes <= 0) {
    throw new Error("备份Envelope最大COSE长度限制无效");
  }
  return { maxPayloadBytes, maxCoseBytes };
}

function buildEnvelopeHeader(payloadLength: number): Buffer {
  if (!Number.isSafeInteger(payloadLength) || payloadLength < 0) {
    throw new Error("备份Envelope Payload长度无效");
  }
  const header = Buffer.alloc(BACKUP_ENVELOPE_HEADER_LENGTH);
  BACKUP_ENVELOPE_MAGIC.copy(header, 0);
  header.writeUInt16BE(BACKUP_ENVELOPE_VERSION, 8);
  header.writeBigUInt64BE(BigInt(payloadLength), 10);
  return header;
}

function buildExternalAad(headerBytes: Buffer): Buffer {
  return Buffer.concat([ENVELOPE_PROTOCOL_DOMAIN, headerBytes]);
}

async function readExact(handle: fs.promises.FileHandle, length: number, position: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const result = await handle.read(buffer, offset, length - offset, position + offset);
    if (result.bytesRead <= 0) {
      throw new Error("备份Envelope文件不完整或已损坏");
    }
    offset += result.bytesRead;
  }
  return buffer;
}

async function writeAll(handle: fs.promises.FileHandle, buffer: Buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const result = await handle.write(buffer, offset, buffer.length - offset, null);
    if (result.bytesWritten <= 0) {
      throw new Error("写入备份Envelope文件失败");
    }
    offset += result.bytesWritten;
  }
}

function toEnvelopeInfo(parsed: ParsedCoseSign1, coseLength: number): BackupEnvelopeInfo {
  return {
    format: "envelope",
    version: parsed.metadata.formatVersion,
    payloadLength: parsed.metadata.payloadLength,
    coseLength,
    encryptionMode: parsed.metadata.encryptionMode,
    instanceId: parsed.metadata.instanceId,
    createdAt: parsed.metadata.createdAt,
    keyId: parsed.keyId,
    publicKeyPem: parsed.publicKeyPem,
    signatureAlgorithm: "PS256",
  };
}

async function parseEnvelopeInternal(filePath: string, limits?: BackupEnvelopeLimits): Promise<ParsedEnvelopeInternal> {
  const resolvedLimits = resolveLimits(limits);
  const handle = await fs.promises.open(filePath, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error("备份Envelope不是普通文件");
    }
    const initialFingerprint = createFileStatFingerprint(stat);
    if (stat.size < BACKUP_ENVELOPE_HEADER_LENGTH + 4 + BACKUP_ENVELOPE_FOOTER_LENGTH) {
      throw new Error("备份Envelope文件不完整或已损坏");
    }
    const headerBytes = await readExact(handle, BACKUP_ENVELOPE_HEADER_LENGTH, 0);
    if (!headerBytes.subarray(0, BACKUP_ENVELOPE_MAGIC.length).equals(BACKUP_ENVELOPE_MAGIC)) {
      throw new Error("备份Envelope Magic无效");
    }
    const version = headerBytes.readUInt16BE(8);
    if (version !== BACKUP_ENVELOPE_VERSION) {
      throw new Error("备份Envelope版本不受支持");
    }
    const payloadLengthBig = headerBytes.readBigUInt64BE(10);
    if (payloadLengthBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error("备份Envelope Payload长度超出安全范围");
    }
    const payloadLength = Number(payloadLengthBig);
    if (payloadLength > resolvedLimits.maxPayloadBytes) {
      throw new Error(`备份Envelope Payload超过大小限制（${payloadLength} > ${resolvedLimits.maxPayloadBytes}）`);
    }
    const payloadEnd = BACKUP_ENVELOPE_HEADER_LENGTH + payloadLength;
    const footerPosition = stat.size - BACKUP_ENVELOPE_FOOTER_LENGTH;
    if (payloadEnd + 4 > footerPosition) {
      throw new Error("备份Envelope长度字段无效或文件已损坏");
    }
    const footer = await readExact(handle, BACKUP_ENVELOPE_FOOTER_LENGTH, footerPosition);
    if (!footer.equals(BACKUP_ENVELOPE_FOOTER_MAGIC)) {
      throw new Error("备份Envelope Footer Magic无效");
    }
    const coseLength = (await readExact(handle, 4, payloadEnd)).readUInt32BE(0);
    if (coseLength <= 0 || coseLength > resolvedLimits.maxCoseBytes) {
      throw new Error("备份Envelope COSE长度无效");
    }
    const expectedSize = BigInt(payloadEnd) + 4n + BigInt(coseLength) + BigInt(BACKUP_ENVELOPE_FOOTER_LENGTH);
    if (expectedSize !== BigInt(stat.size)) {
      throw new Error("备份Envelope长度字段与实际文件大小不一致");
    }
    const coseBytes = await readExact(handle, coseLength, payloadEnd + 4);
    const parsed = parseCoseSign1(coseBytes);
    if (parsed.metadata.formatVersion !== version || parsed.metadata.payloadLength !== payloadLength) {
      throw new Error("备份Envelope Header与COSE Protected Header不一致");
    }
    const finalFingerprint = createFileStatFingerprint(await handle.stat());
    if (!isSameFileStatFingerprint(initialFingerprint, finalFingerprint)) {
      throw new Error("备份Envelope文件在解析过程中被修改，请重新读取");
    }
    return {
      filePath,
      headerBytes,
      payloadLength,
      coseBytes,
      parsed,
      info: toEnvelopeInfo(parsed, coseLength),
      fileFingerprint: initialFingerprint,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function isBackupEnvelope(filePath: string): Promise<boolean> {
  try {
    const handle = await fs.promises.open(filePath, "r");
    try {
      const magic = Buffer.alloc(BACKUP_ENVELOPE_MAGIC.length);
      const result = await handle.read(magic, 0, magic.length, 0);
      return result.bytesRead === magic.length && magic.equals(BACKUP_ENVELOPE_MAGIC);
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch (e) {
    return false;
  }
}

export async function inspectBackupEnvelope(filePath: string, opts: { limits?: BackupEnvelopeLimits } = {}): Promise<BackupEnvelopeInfo> {
  const parsed = await parseEnvelopeInternal(filePath, opts.limits);
  return parsed.info;
}

export async function createBackupEnvelope(opts: BackupEnvelopeCreateOptions): Promise<BackupEnvelopeInfo> {
  const limits = resolveLimits(opts.limits);
  const inputStat = await fs.promises.stat(opts.inputPath);
  if (!inputStat.isFile()) {
    throw new Error("待封装备份文件不存在或不是普通文件");
  }
  if (inputStat.size <= 0) {
    throw new Error("待封装备份文件为空");
  }
  if (!Number.isSafeInteger(inputStat.size) || inputStat.size > limits.maxPayloadBytes) {
    throw new Error(`备份Payload大小超过限制（${inputStat.size} > ${limits.maxPayloadBytes} 字节）`);
  }
  const createdAt = opts.createdAt ?? new Date().toISOString();
  const metadata = {
    formatVersion: 1 as const,
    instanceId: opts.instanceId ?? opts.signingKey.instanceId,
    encryptionMode: opts.encryptionMode,
    payloadLength: inputStat.size,
    createdAt,
  };
  const headerBytes = buildEnvelopeHeader(inputStat.size);
  const externalAad = buildExternalAad(headerBytes);
  const coseBytes = await createCoseSign1({
    payloadPath: opts.inputPath,
    payloadStart: 0,
    metadata,
    privateKeyPem: opts.signingKey.privateKeyPem,
    publicKeyPem: opts.signingKey.publicKeyPem,
    externalAad,
  });
  if (coseBytes.length <= 0 || coseBytes.length > limits.maxCoseBytes) {
    throw new Error("备份Envelope COSE对象过大");
  }
  const outputHandle = await fs.promises.open(opts.outputPath, "wx", 0o600);
  try {
    await writeAll(outputHandle, headerBytes);
    const inputHandle = await fs.promises.open(opts.inputPath, "r");
    try {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, inputStat.size));
      let offset = 0;
      let remaining = inputStat.size;
      while (remaining > 0) {
        const toRead = Math.min(buffer.length, remaining);
        const result = await inputHandle.read(buffer, 0, toRead, offset);
        if (result.bytesRead <= 0) {
          throw new Error("待封装备份文件在写入过程中发生变化");
        }
        await writeAll(outputHandle, buffer.subarray(0, result.bytesRead));
        offset += result.bytesRead;
        remaining -= result.bytesRead;
      }
    } finally {
      await inputHandle.close().catch(() => undefined);
    }
    const coseLength = Buffer.alloc(4);
    coseLength.writeUInt32BE(coseBytes.length, 0);
    await writeAll(outputHandle, coseLength);
    await writeAll(outputHandle, coseBytes);
    await writeAll(outputHandle, BACKUP_ENVELOPE_FOOTER_MAGIC);
    await outputHandle.sync();
    await outputHandle.chmod(0o600);
  } catch (e) {
    await outputHandle.close().catch(() => undefined);
    await fs.promises.rm(opts.outputPath, { force: true }).catch(() => undefined);
    throw e;
  }
  await outputHandle.close();
  const verified = await verifyBackupEnvelope(opts.outputPath, { limits });
  if (!verified.valid || !verified.info) {
    await fs.promises.rm(opts.outputPath, { force: true }).catch(() => undefined);
    throw new Error(verified.reason || "备份Envelope生成后校验失败");
  }
  return verified.info;
}

export async function verifyBackupEnvelope(filePath: string, opts: { limits?: BackupEnvelopeLimits; extractToPath?: string; signal?: AbortSignal } = {}): Promise<BackupEnvelopeVerification> {
  let parsed: ParsedEnvelopeInternal;
  try {
    throwIfAborted(opts.signal);
    parsed = await parseEnvelopeInternal(filePath, opts.limits);
    throwIfAborted(opts.signal);
  } catch (e: any) {
    return {
      valid: false,
      verified: false,
      payloadVerified: false,
      reason: e?.message || "备份Envelope格式无效",
    };
  }
  let outputHandle: fs.promises.FileHandle | null = null;
  let outputCreated = false;
  try {
    throwIfAborted(opts.signal);
    await assertFileStatUnchanged(filePath, parsed.fileFingerprint);
    if (opts.extractToPath) {
      outputHandle = await fs.promises.open(opts.extractToPath, "wx", 0o600);
      outputCreated = true;
    }
    const verified = await verifyCoseSign1({
      coseBytes: parsed.coseBytes,
      payloadPath: filePath,
      payloadStart: BACKUP_ENVELOPE_HEADER_LENGTH,
      externalAad: buildExternalAad(parsed.headerBytes),
      onPayloadChunk: outputHandle
        ? async chunk => {
            await writeAll(outputHandle as fs.promises.FileHandle, chunk);
          }
        : undefined,
      signal: opts.signal,
    });
    throwIfAborted(opts.signal);
    await assertFileStatUnchanged(filePath, parsed.fileFingerprint);
    if (outputHandle) {
      await outputHandle.sync();
      await outputHandle.chmod(0o600);
      await outputHandle.close();
      outputHandle = null;
    }
    return {
      valid: true,
      verified: true,
      payloadVerified: true,
      info: toEnvelopeInfo(verified, parsed.coseBytes.length),
    };
  } catch (e: any) {
    if (outputHandle) {
      await outputHandle.close().catch(() => undefined);
      outputHandle = null;
    }
    if (outputCreated && opts.extractToPath) {
      await fs.promises.rm(opts.extractToPath, { force: true }).catch(() => undefined);
    }
    return {
      valid: false,
      verified: false,
      payloadVerified: false,
      info: parsed.info,
      reason: e?.message || "备份Envelope签名校验失败",
    };
  }
}

export async function extractBackupEnvelopePayload(opts: { filePath: string; outputPath: string; limits?: BackupEnvelopeLimits; signal?: AbortSignal }): Promise<BackupEnvelopeInfo> {
  const verified = await verifyBackupEnvelope(opts.filePath, { limits: opts.limits, extractToPath: opts.outputPath, signal: opts.signal });
  if (!verified.valid || !verified.info) {
    throw new Error(verified.reason || "备份Envelope签名校验失败");
  }
  return verified.info;
}
