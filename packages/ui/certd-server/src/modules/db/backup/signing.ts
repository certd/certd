import crypto from "node:crypto";
import type { BackupManifest, BackupManifestSignature } from "./archive.js";

export const SIGNING_SUBJECT = "CN=Certd Backup";
const LOCAL_SIGNING_SUBJECT_PATTERN = /^CN=Certd Backup [0-9A-F]{8}$/;
const INSTANCE_ID_PATTERN = /^inst-[0-9a-f]{16}$/;

export function createSigningInstanceId() {
  return `inst-${crypto.randomBytes(8).toString("hex")}`;
}

export function normalizeSigningInstanceId(instanceId?: string) {
  const value = String(instanceId || "").trim();
  if (INSTANCE_ID_PATTERN.test(value)) {
    return value;
  }
  return createSigningInstanceId();
}

export function createSigningSubject(instanceId?: string) {
  const normalizedInstanceId = normalizeSigningInstanceId(instanceId);
  const suffix = normalizedInstanceId.slice(-8).toUpperCase();
  return `${SIGNING_SUBJECT} ${suffix}`;
}

export function normalizeLocalSigningSubject(signer?: string, instanceId?: string) {
  const value = String(signer || "").trim();
  if (LOCAL_SIGNING_SUBJECT_PATTERN.test(value)) {
    return value;
  }
  return createSigningSubject(instanceId);
}

export function createImportedSigningSubject(keyId: string) {
  const suffix = String(keyId || "").slice(0, 8).toUpperCase();
  return `${SIGNING_SUBJECT} ${suffix}`;
}

export function createEncryptionPublicKeySubject(keyId: string) {
  const suffix = String(keyId || "").slice(0, 8).toUpperCase();
  return `${SIGNING_SUBJECT} Encryption ${suffix}`;
}


export type BackupInstanceCheckStatus = "same" | "different" | "key_changed" | "unknown";

export type BackupInstanceCheck = {
  status: BackupInstanceCheckStatus;
  currentInstanceId?: string;
  backupInstanceId?: string;
  currentKeyId?: string;
  backupKeyId?: string;
  requiresConfirmation: boolean;
};

export function checkBackupInstanceIdentity(opts: {
  current?: { instanceId?: string; keyId?: string } | null;
  signature?: { instance_id?: string; key_id?: string } | null;
}): BackupInstanceCheck {
  const currentInstanceId = opts.current?.instanceId || undefined;
  const currentKeyId = opts.current?.keyId || undefined;
  const backupInstanceId = opts.signature?.instance_id || undefined;
  const backupKeyId = opts.signature?.key_id || undefined;
  const fields = { currentInstanceId, backupInstanceId, currentKeyId, backupKeyId };
  if (!currentInstanceId || !currentKeyId || !backupInstanceId || !backupKeyId) {
    return { status: "unknown", ...fields, requiresConfirmation: true };
  }
  if (currentInstanceId !== backupInstanceId) {
    return { status: "different", ...fields, requiresConfirmation: true };
  }
  if (currentKeyId !== backupKeyId) {
    return { status: "key_changed", ...fields, requiresConfirmation: true };
  }
  return { status: "same", ...fields, requiresConfirmation: false };
}

export type BackupSigningKey = {
  privateKeyPem: string;
  publicKeyPem: string;
  keyId: string;
  signer: string;
  instanceId: string;
};

export type BackupSignatureStatus = "valid" | "invalid" | "untrusted" | "unsigned";

export type BackupSignatureState = {
  status: BackupSignatureStatus;
  verified: boolean;
  signer?: string;
  keyId?: string;
  instanceId?: string;
  publicKeyPem?: string;
  reason?: string;
};

export type BackupSigningKeyInfo = {
  keyId: string;
  signer: string;
  publicKeyPem: string;
  source: "local" | "imported";
  remark?: string;
  instanceId?: string;
  usage?: "signature" | "encryption";
  createTime?: string;
};

export type BackupManifestSigner = (manifest: BackupManifest) => BackupManifestSignature | Promise<BackupManifestSignature>;

function sortValue(value: any): any {
  if (Array.isArray(value)) {
    return value.map(item => sortValue(item));
  }
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const sorted: Record<string, any> = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        sorted[key] = sortValue(value[key]);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalizeManifestForSigning(manifest: BackupManifest) {
  const copy: any = JSON.parse(JSON.stringify(manifest));
  if (copy.signature && typeof copy.signature === "object") {
    // 仅排除签名值本身，签名算法、签名者、key_id、签名时间均纳入签名保护
    delete copy.signature.value;
  }
  return JSON.stringify(sortValue(copy));
}

export function getSigningPublicKeyId(publicKeyPem: string) {
  const publicKey = crypto.createPublicKey(publicKeyPem);
  const der = publicKey.export({ type: "spki", format: "der" });
  return crypto.createHash("sha256").update(der).digest("hex");
}

export function normalizeSigningPublicKeyPem(publicKeyPem: string) {
  const trimmed = String(publicKeyPem || "").trim();
  if (!trimmed) {
    throw new Error("请填写需要信任的备份签名公钥PEM");
  }
  if (trimmed.includes("PRIVATE KEY")) {
    throw new Error("只能导入备份签名公钥，不能导入私钥");
  }
  let publicKey: crypto.KeyObject;
  try {
    publicKey = crypto.createPublicKey(trimmed);
  } catch (e) {
    throw new Error("备份签名公钥格式无效，请填写PEM格式公钥");
  }
  if (publicKey.asymmetricKeyType !== "rsa") {
    throw new Error("备份签名公钥仅支持RSA");
  }
  const modulusLength = publicKey.asymmetricKeyDetails?.modulusLength;
  if (!modulusLength || modulusLength < 2048) {
    throw new Error("备份签名公钥 RSA 密钥长度不能低于2048位");
  }
  return publicKey.export({ type: "spki", format: "pem" }).toString();
}

export function buildBackupSigningKeyFromPrivate(privateKeyPem: string, signer?: string, instanceId?: string): BackupSigningKey {
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  if (privateKey.asymmetricKeyType !== "rsa") {
    throw new Error("备份签名私钥仅支持RSA");
  }
  const modulusLength = privateKey.asymmetricKeyDetails?.modulusLength;
  if (!modulusLength || modulusLength < 2048) {
    throw new Error("备份签名私钥 RSA 密钥长度不能低于2048位");
  }
  const publicKeyPem = crypto.createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
  const normalizedInstanceId = normalizeSigningInstanceId(instanceId);
  return {
    privateKeyPem,
    publicKeyPem,
    keyId: getSigningPublicKeyId(publicKeyPem),
    signer: normalizeLocalSigningSubject(signer, normalizedInstanceId),
    instanceId: normalizedInstanceId,
  };
}

export function createBackupSigningKey(signer?: string, instanceId?: string): BackupSigningKey {
  const pair = crypto.generateKeyPairSync("rsa", {
    modulusLength: 3072,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return buildBackupSigningKeyFromPrivate(pair.privateKey, signer, instanceId);
}

export function createBackupManifestSignature(manifest: BackupManifest, signingKey: BackupSigningKey): BackupManifestSignature {
  const privateKey = crypto.createPrivateKey(signingKey.privateKeyPem);
  if (privateKey.asymmetricKeyType !== "rsa") {
    throw new Error("备份签名私钥仅支持RSA");
  }
  const modulusLength = privateKey.asymmetricKeyDetails?.modulusLength;
  if (!modulusLength || modulusLength < 2048) {
    throw new Error("备份签名私钥 RSA 密钥长度不能低于2048位");
  }
  const algorithm: BackupManifestSignature["algorithm"] = "RSA-SHA256";
  const signatureMeta = {
    algorithm,
    signer: signingKey.signer,
    key_id: signingKey.keyId,
    instance_id: signingKey.instanceId,
    public_key_pem: signingKey.publicKeyPem,
    signed_at: new Date().toISOString(),
  };
  const payload = Buffer.from(canonicalizeManifestForSigning({ ...manifest, signature: { ...signatureMeta, value: "" } }), "utf8");
  const value = crypto.sign("sha256", payload, privateKey).toString("base64");
  return {
    ...signatureMeta,
    value,
  };
}

export function verifyBackupManifestSignature(manifest: BackupManifest, trustedPublicKeyPems: string[] = []): BackupSignatureState {
  const signature = manifest.signature;
  if (!signature) {
    return { status: "unsigned", verified: false, signer: SIGNING_SUBJECT, reason: "备份清单缺少数字签名" };
  }
  if (
    signature.algorithm !== "RSA-SHA256" ||
    typeof signature.value !== "string" ||
    !signature.value ||
    typeof signature.key_id !== "string" ||
    !signature.key_id ||
    typeof signature.signer !== "string" ||
    !signature.signer ||
    typeof signature.signed_at !== "string" ||
    !signature.signed_at ||
    (signature.instance_id !== undefined && typeof signature.instance_id !== "string") ||
    (signature.public_key_pem !== undefined && typeof signature.public_key_pem !== "string")
  ) {
    return { status: "invalid", verified: false, reason: "备份数字签名格式无效" };
  }
  let embeddedPublicKeyPem: string | undefined;
  if (signature.public_key_pem) {
    try {
      embeddedPublicKeyPem = normalizeSigningPublicKeyPem(signature.public_key_pem);
      const embeddedKeyId = getSigningPublicKeyId(embeddedPublicKeyPem);
      if (embeddedKeyId !== signature.key_id) {
        return { status: "invalid", verified: false, keyId: signature.key_id, reason: "备份签名公钥指纹与签名密钥标识不匹配" };
      }
    } catch (e: any) {
      return { status: "invalid", verified: false, keyId: signature.key_id, reason: "备份签名内置公钥格式无效" };
    }
  }
  let payload: Buffer;
  let signatureBuffer: Buffer;
  try {
    payload = Buffer.from(canonicalizeManifestForSigning(manifest), "utf8");
    signatureBuffer = Buffer.from(signature.value, "base64");
  } catch (e: any) {
    return { status: "invalid", verified: false, keyId: signature.key_id, reason: "备份数字签名内容无法解析" };
  }
  let matchedKey = false;
  for (const publicKeyPem of trustedPublicKeyPems || []) {
    try {
      const keyId = getSigningPublicKeyId(publicKeyPem);
      if (keyId !== signature.key_id) {
        continue;
      }
      matchedKey = true;
      const ok = crypto.verify("sha256", payload, publicKeyPem, signatureBuffer);
      if (ok) {
        return { status: "valid", verified: true, signer: signature.signer, keyId, instanceId: signature.instance_id };
      }
    } catch (e) {
      continue;
    }
  }
  if (matchedKey) {
    return { status: "invalid", verified: false, keyId: signature.key_id, signer: signature.signer, reason: "备份清单数字签名校验失败，内容可能已被篡改" };
  }
  if (embeddedPublicKeyPem) {
    try {
      const ok = crypto.verify("sha256", payload, embeddedPublicKeyPem, signatureBuffer);
      if (!ok) {
        return {
          status: "invalid",
          verified: false,
          keyId: signature.key_id,
          signer: signature.signer,
          reason: "备份清单数字签名校验失败，内容可能已被篡改",
        };
      }
    } catch (e: any) {
      return {
        status: "invalid",
        verified: false,
        keyId: signature.key_id,
        signer: signature.signer,
        reason: "备份清单数字签名校验异常",
      };
    }
  }
  return {
    status: "untrusted",
    verified: false,
    keyId: signature.key_id,
    signer: signature.signer,
    instanceId: signature.instance_id,
    publicKeyPem: embeddedPublicKeyPem,
    reason: `备份签名公钥不受信任（指纹: ${signature.key_id}），请先导入源实例的签名公钥`,
  };
}
