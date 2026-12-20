import crypto from "node:crypto";
import type { BackupManifest, BackupManifestSignature } from "./archive.js";

export const SIGNING_SUBJECT = "CN=Certd";

export type BackupSigningKey = {
  privateKeyPem: string;
  publicKeyPem: string;
  keyId: string;
};

export type BackupSignatureStatus = "valid" | "invalid" | "untrusted" | "unsigned";

export type BackupSignatureState = {
  status: BackupSignatureStatus;
  verified: boolean;
  signer?: string;
  keyId?: string;
  reason?: string;
};

export type BackupSigningKeyInfo = {
  keyId: string;
  signer: string;
  publicKeyPem: string;
  source: "local" | "imported";
  remark?: string;
};

export type BackupManifestSigner = (manifest: BackupManifest) => BackupManifestSignature | Promise<BackupManifestSignature>;

function sortValue(value: any): any {
  if (Array.isArray(value)) {
    return value.map(item => sortValue(item));
  }
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const sorted: Record<string, any> = {};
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
  return crypto.createHash("sha256").update(der).digest("hex").slice(0, 32);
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
  if (publicKey.asymmetricKeyType !== "rsa" && publicKey.asymmetricKeyType !== "ed25519") {
    throw new Error("备份签名公钥仅支持RSA或Ed25519");
  }
  return publicKey.export({ type: "spki", format: "pem" }).toString();
}

export function buildBackupSigningKeyFromPrivate(privateKeyPem: string): BackupSigningKey {
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  if (privateKey.asymmetricKeyType !== "rsa" && privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("备份签名私钥必须为RSA或Ed25519密钥");
  }
  const publicKeyPem = crypto.createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
  return {
    privateKeyPem,
    publicKeyPem,
    keyId: getSigningPublicKeyId(publicKeyPem),
  };
}

export function createBackupSigningKey(): BackupSigningKey {
  const pair = crypto.generateKeyPairSync("rsa", {
    modulusLength: 3072,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return buildBackupSigningKeyFromPrivate(pair.privateKey);
}

export function createBackupManifestSignature(manifest: BackupManifest, signingKey: BackupSigningKey): BackupManifestSignature {
  const privateKey = crypto.createPrivateKey(signingKey.privateKeyPem);
  let algorithm: "RSA-SHA256" | "Ed25519";
  if (privateKey.asymmetricKeyType === "ed25519") {
    algorithm = "Ed25519";
  } else {
    algorithm = "RSA-SHA256";
  }
  const signatureMeta = {
    algorithm,
    signer: SIGNING_SUBJECT,
    key_id: signingKey.keyId,
    signed_at: new Date().toISOString(),
  };
  const payload = Buffer.from(canonicalizeManifestForSigning({ ...manifest, signature: { ...signatureMeta, value: "" } }), "utf8");
  let value: string;
  if (algorithm === "Ed25519") {
    value = crypto.sign(null, payload, privateKey).toString("base64");
  } else {
    value = crypto.sign("sha256", payload, privateKey).toString("base64");
  }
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
    (signature.algorithm !== "RSA-SHA256" && signature.algorithm !== "Ed25519") ||
    typeof signature.value !== "string" ||
    !signature.value ||
    typeof signature.key_id !== "string" ||
    !signature.key_id ||
    typeof signature.signer !== "string" ||
    !signature.signer ||
    typeof signature.signed_at !== "string" ||
    !signature.signed_at
  ) {
    return { status: "invalid", verified: false, reason: "备份数字签名格式无效" };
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
      if (signature.algorithm === "Ed25519") {
        const ok = crypto.verify(null, payload, publicKeyPem, signatureBuffer);
        if (ok) {
          return { status: "valid", verified: true, signer: signature.signer, keyId };
        }
      } else {
        const ok = crypto.verify("sha256", payload, publicKeyPem, signatureBuffer);
        if (ok) {
          return { status: "valid", verified: true, signer: signature.signer, keyId };
        }
      }
    } catch (e) {
      continue;
    }
  }
  if (matchedKey) {
    return { status: "invalid", verified: false, keyId: signature.key_id, signer: signature.signer, reason: "备份清单数字签名校验失败，内容可能已被篡改" };
  }
  return {
    status: "untrusted",
    verified: false,
    keyId: signature.key_id,
    signer: signature.signer,
    reason: `备份签名公钥不受信任（指纹: ${signature.key_id}），请先导入源实例的签名公钥`,
  };
}
