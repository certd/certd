import { Inject, Provide, Scope, ScopeEnum } from "@midwayjs/core";
import { InjectEntityModel } from "@midwayjs/typeorm";
import { Repository } from "typeorm";
import { EncryptService } from "@certd/lib-server";
import type { BackupManifest, BackupManifestSignature } from "./archive.js";
import { DbBackupSigningKeyEntity } from "../entity/db-backup-signing-key.js";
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

const TRUSTED_KEY_REMARK_MAX_LENGTH = 200;

@Provide()
@Scope(ScopeEnum.Singleton)
export class DbBackupSigningService {
  @Inject()
  encryptService: EncryptService;

  @InjectEntityModel(DbBackupSigningKeyEntity)
  repository: Repository<DbBackupSigningKeyEntity>;

  private loadingPromise: Promise<BackupSigningKey> | null = null;

  private async ensureEncryptorReady() {
    if (!this.encryptService.encryptor) {
      await this.encryptService.doInit();
    }
  }

  private async loadLocalRow() {
    const rows = await this.repository.find();
    return rows.find(item => item.localSlot === 1) || rows.find(item => item.localSlot == null && Boolean(item?.encryptedPrivateKey)) || null;
  }

  private async loadTrustedRows() {
    const rows = await this.repository.find();
    return rows.filter(item => !item?.encryptedPrivateKey && item.localSlot !== 1);
  }

  async loadExistingSigningKey(): Promise<BackupSigningKey | null> {
    const row = await this.loadLocalRow();
    if (!row?.encryptedPrivateKey) {
      return null;
    }
    await this.ensureEncryptorReady();
    const privateKeyPem = this.encryptService.decrypt(row.encryptedPrivateKey);
    const instanceId = normalizeSigningInstanceId(row.instanceId);
    const signer = normalizeLocalSigningSubject(row.signer, instanceId);
    const key = buildBackupSigningKeyFromPrivate(privateKeyPem, signer, instanceId);
    if (
      key.keyId !== row.keyId ||
      key.publicKeyPem !== row.publicKeyPem ||
      row.signer !== key.signer ||
      row.instanceId !== key.instanceId ||
      row.localSlot !== 1
    ) {
      row.publicKeyPem = key.publicKeyPem;
      row.keyId = key.keyId;
      row.signer = key.signer;
      row.instanceId = key.instanceId;
      row.localSlot = 1;
      row.updateTime = new Date();
      await this.repository.save(row);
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
    const now = new Date();
    const entity = new DbBackupSigningKeyEntity();
    entity.localSlot = 1;
    entity.instanceId = key.instanceId;
    entity.encryptedPrivateKey = this.encryptService.encrypt(key.privateKeyPem);
    entity.publicKeyPem = key.publicKeyPem;
    entity.keyId = key.keyId;
    entity.signer = key.signer;
    entity.remark = "";
    entity.createTime = now;
    entity.updateTime = now;
    try {
      await this.repository.save(entity);
      return key;
    } catch (e) {
      // 多实例并发首次生成时以数据库已有记录为准
      const existing = await this.loadLocalRow();
      if (existing?.encryptedPrivateKey) {
        return await this.loadOrCreateSigningKey();
      }
      throw e;
    }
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

  private normalizeRemark(remark?: string) {
    const value = String(remark ?? "").trim();
    if (value.length > TRUSTED_KEY_REMARK_MAX_LENGTH) {
      throw new Error(`签名公钥备注不能超过${TRUSTED_KEY_REMARK_MAX_LENGTH}个字符`);
    }
    return value;
  }

  private toTrustedKeyInfo(row: DbBackupSigningKeyEntity): BackupSigningKeyInfo | null {
    if (!row?.publicKeyPem) {
      return null;
    }
    try {
      const publicKeyPem = normalizeSigningPublicKeyPem(row.publicKeyPem);
      const keyId = getSigningPublicKeyId(publicKeyPem);
      return {
        keyId,
        signer: row.signer || createImportedSigningSubject(keyId),
        publicKeyPem,
        source: "imported",
        remark: row.remark || "",
      };
    } catch (e) {
      return null;
    }
  }

  async getTrustedPublicKeys(): Promise<string[]> {
    const localRow = await this.loadLocalRow();
    const keys: string[] = [];
    if (localRow) {
      try {
        await this.ensureEncryptorReady();
        const privateKeyPem = this.encryptService.decrypt(localRow.encryptedPrivateKey);
        keys.push(buildBackupSigningKeyFromPrivate(privateKeyPem).publicKeyPem);
      } catch (e) {
        // 解密失败时回退使用数据库保存的公钥（例如数据库恢复后尚未重启）
        try {
          keys.push(normalizeSigningPublicKeyPem(localRow.publicKeyPem));
        } catch (publicKeyError) {
          // 公钥损坏时不信任
        }
      }
    }
    const trustedRows = await this.loadTrustedRows();
    for (const item of trustedRows) {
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
    const trustedRows = await this.loadTrustedRows();
    const importedMap = new Map<string, BackupSigningKeyInfo>();
    for (const row of trustedRows) {
      const info = this.toTrustedKeyInfo(row);
      if (!info || (local && info.keyId === local.keyId)) {
        continue;
      }
      importedMap.set(info.keyId, info);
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
    const trustedRows = await this.loadTrustedRows();
    let entity = trustedRows.find(item => item.keyId === keyId) || null;
    const now = new Date();
    const signer = createImportedSigningSubject(keyId);
    if (entity) {
      entity.publicKeyPem = normalizedPem;
      entity.signer = signer;
      entity.remark = normalizedRemark;
      entity.updateTime = now;
    } else {
      entity = new DbBackupSigningKeyEntity();
      entity.localSlot = null;
      entity.instanceId = null as any;
      entity.encryptedPrivateKey = null as any;
      entity.publicKeyPem = normalizedPem;
      entity.keyId = keyId;
      entity.signer = signer;
      entity.remark = normalizedRemark;
      entity.createTime = now;
      entity.updateTime = now;
    }
    await this.repository.save(entity);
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
    if (!/^[0-9a-f]{32}$/.test(normalizedKeyId)) {
      throw new Error("签名公钥指纹格式无效");
    }
    const normalizedRemark = this.normalizeRemark(remark);
    const trustedRows = await this.loadTrustedRows();
    const entity = trustedRows.find(item => item.keyId === normalizedKeyId);
    if (!entity) {
      throw new Error("信任的签名公钥不存在");
    }
    entity.remark = normalizedRemark;
    entity.updateTime = new Date();
    await this.repository.save(entity);
    return {
      keyId: entity.keyId,
      signer: entity.signer || createImportedSigningSubject(entity.keyId),
      publicKeyPem: entity.publicKeyPem,
      source: "imported" as const,
      remark: entity.remark,
    };
  }

  async removeTrustedSigningKey(keyId: string) {
    const normalizedKeyId = String(keyId || "").trim();
    if (!/^[0-9a-f]{32}$/.test(normalizedKeyId)) {
      throw new Error("签名公钥指纹格式无效");
    }
    const trustedRows = await this.loadTrustedRows();
    const entity = trustedRows.find(item => item.keyId === normalizedKeyId);
    if (!entity) {
      return false;
    }
    await this.repository.remove(entity);
    return true;
  }
}
