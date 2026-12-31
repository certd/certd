import { Inject, Provide, Scope, ScopeEnum } from "@midwayjs/core";
import { BaseSettings, EncryptService, SysSettingsService } from "@certd/lib-server";
import type { BackupManifest, BackupManifestSignature } from "./archive.js";
import {
  buildBackupSigningKeyFromPrivate,
  createBackupManifestSignature,
  createBackupSigningKey,
  getSigningPublicKeyId,
  normalizeSigningPublicKeyPem,
  normalizeLocalSigningSubject,
  normalizeSigningInstanceId,
  createImportedSigningSubject,
  type BackupSigningKey,
  type BackupSigningKeyInfo,
} from "./signing.js";
import { createBackupEnvelope, verifyBackupEnvelope as verifyBackupEnvelopeFile, type BackupEnvelopeEncryptionMode, type BackupEnvelopeInfo, type BackupEnvelopeVerification } from "./envelope.js";

const TRUSTED_KEY_REMARK_MAX_LENGTH = 200;

export type LocalSigningKeyRecord = {
  instanceId: string;
  encryptedPrivateKey: string;
  publicKeyPem: string;
  keyId: string;
  signer: string;
  createTime?: string;
  updateTime?: string;
};

export type TrustedSigningKeyRecord = {
  keyId: string;
  publicKeyPem: string;
  signer: string;
  remark?: string;
  createTime?: string;
  updateTime?: string;
};

export type BackupEnvelopeSignerTrust = "local" | "trusted" | "unknown";

export type BackupEnvelopeVerifyResult = {
  verification: BackupEnvelopeVerification;
  signerTrust: BackupEnvelopeSignerTrust;
  localKeyId?: string;
};

export class DbBackupSigningSetting extends BaseSettings {
  static __key__ = "sys.db.backup.signingKeys";
  static __title__ = "数据库备份签名密钥";
  local: LocalSigningKeyRecord | null = null;
  trusted: TrustedSigningKeyRecord[] = [];
}

@Provide()
@Scope(ScopeEnum.Singleton)
export class DbBackupSigningService {
  @Inject()
  encryptService: EncryptService;

  @Inject()
  sysSettingsService: SysSettingsService;

  private loadingPromise: Promise<BackupSigningKey> | null = null;

  private async ensureEncryptorReady() {
    if (!this.encryptService.encryptor) {
      await this.encryptService.doInit();
    }
  }

  private async getSetting() {
    return await this.sysSettingsService.getSetting<DbBackupSigningSetting>(DbBackupSigningSetting);
  }

  private async saveSetting(setting: DbBackupSigningSetting) {
    await this.sysSettingsService.saveSetting(setting);
  }

  async loadExistingSigningKey(): Promise<BackupSigningKey | null> {
    const setting = await this.getSetting();
    const local = setting.local;
    if (!local?.encryptedPrivateKey) {
      return null;
    }
    await this.ensureEncryptorReady();
    const privateKeyPem = this.encryptService.decrypt(local.encryptedPrivateKey);
    const instanceId = normalizeSigningInstanceId(local.instanceId);
    const signer = normalizeLocalSigningSubject(local.signer, instanceId);
    const key = buildBackupSigningKeyFromPrivate(privateKeyPem, signer, instanceId);
    if (key.keyId !== local.keyId || key.publicKeyPem !== local.publicKeyPem || local.signer !== key.signer || local.instanceId !== key.instanceId) {
      setting.local = {
        ...local,
        instanceId: key.instanceId,
        publicKeyPem: key.publicKeyPem,
        keyId: key.keyId,
        signer: key.signer,
        updateTime: new Date().toISOString(),
      };
      await this.saveSetting(setting);
    }
    return key;
  }

  private async loadOrCreateSigningKey(): Promise<BackupSigningKey> {
    const existingKey = await this.loadExistingSigningKey();
    if (existingKey) {
      return existingKey;
    }
    const key = createBackupSigningKey();
    await this.ensureEncryptorReady();
    const setting = await this.getSetting();
    const existing = setting.local;
    if (existing?.encryptedPrivateKey) {
      return await this.loadOrCreateSigningKey();
    }
    const now = new Date().toISOString();
    setting.local = {
      instanceId: key.instanceId,
      encryptedPrivateKey: this.encryptService.encrypt(key.privateKeyPem),
      publicKeyPem: key.publicKeyPem,
      keyId: key.keyId,
      signer: key.signer,
      createTime: now,
      updateTime: now,
    };
    await this.saveSetting(setting);
    return key;
  }

  async ensureSigningKey(): Promise<BackupSigningKey> {
    if (!this.loadingPromise) {
      this.loadingPromise = this.loadOrCreateSigningKey().finally(() => {
        this.loadingPromise = null;
      });
    }
    return await this.loadingPromise;
  }

  async signManifest(manifest: BackupManifest): Promise<BackupManifestSignature> {
    const signingKey = await this.ensureSigningKey();
    return createBackupManifestSignature(manifest, signingKey);
  }

  async signBackupEnvelope(opts: { inputPath: string; outputPath: string; encryptionMode: BackupEnvelopeEncryptionMode; createdAt?: string }): Promise<BackupEnvelopeInfo> {
    const signingKey = await this.ensureSigningKey();
    return await createBackupEnvelope({
      inputPath: opts.inputPath,
      outputPath: opts.outputPath,
      signingKey,
      encryptionMode: opts.encryptionMode,
      createdAt: opts.createdAt,
    });
  }

  async verifyBackupEnvelope(filePath: string, opts: { extractToPath?: string; signal?: AbortSignal } = {}): Promise<BackupEnvelopeVerifyResult> {
    const verification = await verifyBackupEnvelopeFile(filePath, { extractToPath: opts.extractToPath, signal: opts.signal });
    let signerTrust: BackupEnvelopeSignerTrust = "unknown";
    let localKeyId: string | undefined;
    if (verification.valid && verification.info) {
      const local = await this.loadExistingSigningKey();
      localKeyId = local?.keyId;
      if (localKeyId && verification.info.keyId === localKeyId) {
        signerTrust = "local";
      } else {
        const trustedPublicKeys = await this.getTrustedPublicKeys();
        const matched = trustedPublicKeys.some(publicKeyPem => {
          try {
            return getSigningPublicKeyId(publicKeyPem) === verification.info?.keyId;
          } catch (e) {
            return false;
          }
        });
        if (matched) {
          signerTrust = "trusted";
        }
      }
    }
    return { verification, signerTrust, localKeyId };
  }

  private normalizeRemark(remark?: string) {
    const value = String(remark ?? "").trim();
    if (value.length > TRUSTED_KEY_REMARK_MAX_LENGTH) {
      throw new Error(`签名公钥备注不能超过${TRUSTED_KEY_REMARK_MAX_LENGTH}个字符`);
    }
    return value;
  }

  async getTrustedPublicKeys(): Promise<string[]> {
    const setting = await this.getSetting();
    const keys: string[] = [];
    if (setting.local) {
      try {
        await this.ensureEncryptorReady();
        const privateKeyPem = this.encryptService.decrypt(setting.local.encryptedPrivateKey);
        keys.push(buildBackupSigningKeyFromPrivate(privateKeyPem).publicKeyPem);
      } catch (e) {
        try {
          keys.push(normalizeSigningPublicKeyPem(setting.local.publicKeyPem));
        } catch (publicKeyError) {
          // 公钥损坏时不信任
        }
      }
    }
    for (const item of setting.trusted || []) {
      try {
        const publicKeyPem = normalizeSigningPublicKeyPem(item.publicKeyPem);
        if (!keys.includes(publicKeyPem)) {
          keys.push(publicKeyPem);
        }
      } catch (e) {
        continue;
      }
    }
    return keys;
  }

  async listSigningKeys() {
    const setting = await this.getSetting();
    const signingKey = await this.loadExistingSigningKey();
    let local: BackupSigningKeyInfo | null = null;
    if (signingKey) {
      local = {
        keyId: signingKey.keyId,
        signer: signingKey.signer,
        publicKeyPem: signingKey.publicKeyPem,
        source: "local",
        instanceId: signingKey.instanceId,
      };
    }
    const importedMap = new Map<string, BackupSigningKeyInfo>();
    for (const item of setting.trusted || []) {
      if (!item?.publicKeyPem) {
        continue;
      }
      try {
        const publicKeyPem = normalizeSigningPublicKeyPem(item.publicKeyPem);
        const keyId = getSigningPublicKeyId(publicKeyPem);
        if (local && keyId === local.keyId) {
          continue;
        }
        importedMap.set(keyId, {
          keyId,
          signer: item.signer || createImportedSigningSubject(keyId),
          publicKeyPem,
          source: "imported",
          remark: item.remark || "",
        });
      } catch (e) {
        continue;
      }
    }
    const imported = Array.from(importedMap.values()).sort((a, b) => a.keyId.localeCompare(b.keyId));
    return { local, imported };
  }

  async importTrustedSigningKey(publicKeyPem: string, remark?: string) {
    const normalizedPem = normalizeSigningPublicKeyPem(publicKeyPem);
    const keyId = getSigningPublicKeyId(normalizedPem);
    const normalizedRemark = this.normalizeRemark(remark);
    const signingKey = await this.loadExistingSigningKey();
    if (signingKey && keyId === signingKey.keyId) {
      throw new Error("该公钥为当前实例签名公钥，无需重复导入");
    }
    const setting = await this.getSetting();
    const trusted = setting.trusted || [];
    const signer = createImportedSigningSubject(keyId);
    const now = new Date().toISOString();
    const existing = trusted.find(item => item.keyId === keyId);
    if (existing) {
      existing.publicKeyPem = normalizedPem;
      existing.signer = signer;
      existing.remark = normalizedRemark;
    } else {
      trusted.push({
        keyId,
        publicKeyPem: normalizedPem,
        signer,
        remark: normalizedRemark,
        createTime: now,
      });
    }
    setting.trusted = trusted;
    await this.saveSetting(setting);
    return {
      keyId,
      signer,
      publicKeyPem: normalizedPem,
      source: "imported" as const,
      remark: normalizedRemark,
    };
  }

  async updateTrustedSigningKeyRemark(keyId: string, remark: string) {
    const normalizedKeyId = String(keyId || "").trim();
    if (!/^[0-9a-f]{64}$/.test(normalizedKeyId)) {
      throw new Error("签名公钥指纹格式无效");
    }
    const normalizedRemark = this.normalizeRemark(remark);
    const setting = await this.getSetting();
    const item = (setting.trusted || []).find(entry => entry.keyId === normalizedKeyId);
    if (!item) {
      throw new Error("信任的签名公钥不存在");
    }
    item.remark = normalizedRemark;
    await this.saveSetting(setting);
    return {
      keyId: item.keyId,
      signer: item.signer || createImportedSigningSubject(item.keyId),
      publicKeyPem: item.publicKeyPem,
      source: "imported" as const,
      remark: item.remark,
    };
  }

  async removeTrustedSigningKey(keyId: string) {
    const normalizedKeyId = String(keyId || "").trim();
    if (!/^[0-9a-f]{64}$/.test(normalizedKeyId)) {
      throw new Error("签名公钥指纹格式无效");
    }
    const setting = await this.getSetting();
    const trusted = setting.trusted || [];
    const next = trusted.filter(item => item.keyId !== normalizedKeyId);
    if (next.length === trusted.length) {
      return false;
    }
    setting.trusted = next;
    await this.saveSetting(setting);
    return true;
  }
}
