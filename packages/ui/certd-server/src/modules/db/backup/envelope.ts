import fs from "node:fs";
import { createCoseSign1, ENVELOPE_PROTOCOL_DOMAIN, parseCoseSign1, verifyCoseSign1, type BackupEnvelopeEncryptionMode, type ParsedCoseSign1 } from "./envelope-cose.js";
export type { BackupEnvelopeEncryptionMode } from "./envelope-cose.js";
import type { BackupSigningKey } from "./signing.js";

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
    return {
      filePath,
      headerBytes,
      payloadLength,
      coseBytes,
      parsed,
      info: toEnvelopeInfo(parsed, coseLength),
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
    parsed = await parseEnvelopeInternal(filePath, opts.limits);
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
    });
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

export async function extractBackupEnvelopePayload(opts: { filePath: string; outputPath: string; limits?: BackupEnvelopeLimits }): Promise<BackupEnvelopeInfo> {
  const verified = await verifyBackupEnvelope(opts.filePath, { limits: opts.limits, extractToPath: opts.outputPath });
  if (!verified.valid || !verified.info) {
    throw new Error(verified.reason || "备份Envelope签名校验失败");
  }
  return verified.info;
}
