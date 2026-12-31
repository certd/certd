import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Encryptor, EncryptService } from "@certd/lib-server";
import { DbBackupSigningService, DbBackupSigningSetting } from "./signing-service.js";
import { createBackupSigningKey, verifyBackupManifestSignature } from "./signing.js";
import type { BackupManifest } from "./archive.js";

function createSettingsFixture() {
  const stored = new Map<string, string>();
  const sysSettingsService = {
    async getSetting<T>(type: any): Promise<T> {
      const bean = new type();
      const raw = stored.get(type.__key__);
      if (raw) {
        Object.assign(bean, JSON.parse(raw));
      }
      return bean;
    },
    async saveSetting(bean: any) {
      stored.set(bean.constructor.__key__, JSON.stringify(bean));
    },
  };
  const encryptService = new EncryptService();
  encryptService.encryptor = new Encryptor(Buffer.alloc(32, 7).toString("base64"));
  const service = new DbBackupSigningService();
  (service as any).sysSettingsService = sysSettingsService;
  (service as any).encryptService = encryptService;
  return { service, stored };
}

function createManifest(): BackupManifest {
  return {
    format_version: 1,
    database_type: "sqlite",
    created_at: new Date().toISOString(),
    files: [{ name: "db.sqlite", size: 1, sha256: "0".repeat(64) }],
  };
}

describe("DbBackupSigningService 系统设置签名密钥", () => {
  it("首次签名时自动生成签名密钥并写入sys_settings，后续复用且不返回私钥", async () => {
    const { service, stored } = createSettingsFixture();
    assert.equal(DbBackupSigningSetting.__key__, "sys.db.backup.signingKeys");

    const before = await service.listSigningKeys();
    assert.equal(before.local, null);
    assert.equal(stored.size, 0);

    const manifest = createManifest();
    manifest.signature = await service.signManifest(manifest);
    assert.match(manifest.signature.signer, /^CN=Certd Backup [0-9A-F]{8}$/);
    assert.match(manifest.signature.key_id, /^[0-9a-f]{64}$/);
    assert.match(manifest.signature.instance_id, /^inst-[0-9a-f]{16}$/);

    const settingsRaw = stored.get("sys.db.backup.signingKeys");
    assert.ok(settingsRaw);
    const settings = JSON.parse(settingsRaw);
    assert.ok(settings.local);
    assert.equal(String(settings.local.encryptedPrivateKey).includes("BEGIN PRIVATE KEY"), false);
    assert.notEqual(settings.local.encryptedPrivateKey, settings.local.privateKeyPem);
    assert.equal(settings.local.publicKeyPem, manifest.signature.public_key_pem);
    assert.equal(settings.local.keyId, manifest.signature.key_id);
    assert.equal(settings.local.signer, manifest.signature.signer);
    assert.deepEqual(settings.trusted, []);

    const reloaded = await service.ensureSigningKey();
    assert.equal(reloaded.privateKeyPem.includes("BEGIN PRIVATE KEY"), true);
    assert.equal(reloaded.keyId, manifest.signature.key_id);
    assert.equal(reloaded.instanceId, manifest.signature.instance_id);

    const listed = await service.listSigningKeys();
    assert.ok(listed.local);
    assert.equal(listed.local.keyId, reloaded.keyId);
    assert.equal(listed.local.publicKeyPem, reloaded.publicKeyPem);
    assert.equal((listed.local as any).privateKeyPem, undefined);
    assert.equal(JSON.stringify(listed).includes("BEGIN PRIVATE KEY"), false);
    assert.equal(verifyBackupManifestSignature(manifest, await service.getTrustedPublicKeys()).status, "valid");
  });

  it("Envelope签名来源区分本机、已信任跨实例与未知来源", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "certd-signing-envelope-"));
    try {
      const inputPath = path.join(tempDir, "payload.zip");
      const outputPath = path.join(tempDir, "backup.zip.cdbk");
      await fs.promises.writeFile(inputPath, crypto.randomBytes(2048));
      const { service: localService } = createSettingsFixture();
      await localService.signBackupEnvelope({
        inputPath,
        outputPath,
        encryptionMode: "none",
        createdAt: "2026-12-31T00:00:00.000Z",
      });
      const localVerified = await localService.verifyBackupEnvelope(outputPath);
      assert.equal(localVerified.verification.valid, true);
      assert.equal(localVerified.verification.payloadVerified, true);
      assert.equal(localVerified.signerTrust, "local");

      const { service: remoteService } = createSettingsFixture();
      const unknownVerified = await remoteService.verifyBackupEnvelope(outputPath);
      assert.equal(unknownVerified.verification.valid, true);
      assert.equal(unknownVerified.signerTrust, "unknown");

      const localKey = await localService.loadExistingSigningKey();
      assert.ok(localKey);
      await remoteService.importTrustedSigningKey(localKey.publicKeyPem, "remote");
      const trustedVerified = await remoteService.verifyBackupEnvelope(outputPath);
      assert.equal(trustedVerified.verification.valid, true);
      assert.equal(trustedVerified.signerTrust, "trusted");

      const tampered = await fs.promises.readFile(outputPath);
      tampered[20] ^= 0xff;
      await fs.promises.writeFile(outputPath, tampered);
      const invalid = await remoteService.verifyBackupEnvelope(outputPath);
      assert.equal(invalid.verification.valid, false);
      assert.equal(invalid.signerTrust, "unknown");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("信任公钥支持导入、备注修改与删除，并保存到同一系统设置", async () => {
    const { service, stored } = createSettingsFixture();
    const local = await service.ensureSigningKey();
    const other = createBackupSigningKey();

    await assert.rejects(() => service.importTrustedSigningKey(other.privateKeyPem), /不能导入私钥/);
    await assert.rejects(() => service.importTrustedSigningKey("invalid"), /格式无效/);
    await assert.rejects(() => service.importTrustedSigningKey(local.publicKeyPem), /当前实例签名公钥/);

    const imported = await service.importTrustedSigningKey(other.publicKeyPem, "  生产实例A  ");
    assert.equal(imported.keyId, other.keyId);
    assert.equal(imported.remark, "生产实例A");
    const settings = JSON.parse(stored.get("sys.db.backup.signingKeys") || "{}");
    assert.equal(settings.trusted.length, 1);
    assert.equal(settings.trusted[0].keyId, other.keyId);
    assert.equal(settings.trusted[0].remark, "生产实例A");
    assert.equal(JSON.stringify(settings.trusted).includes("BEGIN PRIVATE KEY"), false);
    assert.equal(settings.trusted[0].encryptedPrivateKey, undefined);

    const list = await service.listSigningKeys();
    assert.equal(list.imported.length, 1);
    assert.equal(list.imported[0].keyId, other.keyId);
    assert.equal(list.imported[0].remark, "生产实例A");
    const trusted = await service.getTrustedPublicKeys();
    assert.equal(trusted.length, 2);
    assert.equal(trusted.includes(other.publicKeyPem), true);

    const updated = await service.updateTrustedSigningKeyRemark(other.keyId, "备用实例A");
    assert.equal(updated.remark, "备用实例A");
    assert.equal((await service.listSigningKeys()).imported[0].remark, "备用实例A");
    await assert.rejects(() => service.updateTrustedSigningKeyRemark("0".repeat(64), "x"), /信任的签名公钥不存在/);
    await assert.rejects(() => service.updateTrustedSigningKeyRemark("0".repeat(32), "x"), /指纹格式无效/);
    await assert.rejects(() => service.updateTrustedSigningKeyRemark(other.keyId, "x".repeat(201)), /不能超过200/);

    const manifest = createManifest();
    manifest.signature = await service.signManifest(manifest);
    assert.equal(verifyBackupManifestSignature(manifest, [local.publicKeyPem]).verified, true);
    manifest.database_type = "mysql";
    assert.equal(verifyBackupManifestSignature(manifest, [local.publicKeyPem]).status, "invalid");

    const removed = await service.removeTrustedSigningKey(other.keyId);
    assert.equal(removed, true);
    assert.equal((await service.listSigningKeys()).imported.length, 0);
    assert.equal((await service.listSigningKeys()).local?.keyId, local.keyId);
    const afterSettings = JSON.parse(stored.get("sys.db.backup.signingKeys") || "{}");
    assert.equal(afterSettings.trusted.length, 0);
    assert.equal(Boolean(afterSettings.local?.encryptedPrivateKey), true);
  });
});
