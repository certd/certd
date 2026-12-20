import assert from "node:assert/strict";
import { Encryptor, EncryptService } from "@certd/lib-server";
import { DbBackupSigningService } from "./signing-service.js";
import { createBackupSigningKey, verifyBackupManifestSignature } from "./signing.js";
import type { BackupManifest } from "./archive.js";

function createSigningServiceFixture() {
  const rows: any[] = [];
  let nextId = 1;
  const repository = {
    async find() {
      return rows.map(row => ({ ...row }));
    },
    async save(row: any) {
      if (row.id == null) {
        row.id = nextId++;
        rows.push({ ...row });
      } else {
        const index = rows.findIndex(item => item.id === row.id);
        if (index >= 0) {
          rows[index] = { ...row };
        } else {
          rows.push({ ...row });
        }
      }
      return row;
    },
    async remove(row: any) {
      const index = rows.findIndex(item => item.id === row.id);
      if (index >= 0) {
        rows.splice(index, 1);
      }
      return row;
    },
  };
  const encryptService = new EncryptService();
  encryptService.encryptor = new Encryptor(Buffer.alloc(32, 7).toString("base64"));
  const service = new DbBackupSigningService();
  (service as any).repository = repository;
  (service as any).encryptService = encryptService;
  return { service, rows, encryptService };
}
function createManifest(): BackupManifest {
  return {
    format_version: 1,
    database_type: "sqlite",
    created_at: new Date().toISOString(),
    files: [{ name: "db.sqlite", size: 1, sha256: "0".repeat(64) }],
  };
}

describe("DbBackupSigningService 数据库加密签名密钥", () => {
  it("首次备份前不生成密钥，首次签名时生成并以密文保存到数据库独立表，后续复用同一密钥且不返回私钥", async () => {
    const { service, rows } = createSigningServiceFixture();
    const beforeKeys = await service.listSigningKeys();
    assert.equal(beforeKeys.local, null);
    assert.equal(rows.length, 0);
    const key = await service.ensureSigningKey();
    assert.equal(key.privateKeyPem.includes("BEGIN PRIVATE KEY"), true);
    const stored = rows.find(row => Boolean(row.encryptedPrivateKey));
    assert.ok(stored);
    assert.equal(rows.length, 1);
    assert.notEqual(stored.encryptedPrivateKey, key.privateKeyPem);
    assert.equal(String(stored.encryptedPrivateKey).includes("BEGIN PRIVATE KEY"), false);
    assert.equal(stored.publicKeyPem, key.publicKeyPem);
    assert.equal(stored.keyId, key.keyId);

    const reloaded = await service.ensureSigningKey();
    assert.equal(reloaded.keyId, key.keyId);
    assert.equal(reloaded.privateKeyPem, key.privateKeyPem);

    const keyInfo = await service.listSigningKeys();
    assert.ok(keyInfo.local);
    assert.equal(keyInfo.local.keyId, key.keyId);
    assert.equal(keyInfo.local.publicKeyPem, key.publicKeyPem);
    assert.equal((keyInfo.local as any).privateKeyPem, undefined);
    assert.equal(JSON.stringify(keyInfo).includes("BEGIN PRIVATE KEY"), false);

    const manifest = createManifest();
    manifest.signature = await service.signManifest(manifest);
    assert.equal(verifyBackupManifestSignature(manifest, [keyInfo.local.publicKeyPem]).status, "valid");
  });

  it("其他实例公钥以无密钥行保存，支持导入、备注、修改备注和删除", async () => {
    const { service, rows } = createSigningServiceFixture();
    const local = await service.ensureSigningKey();
    const other = createBackupSigningKey();
    await assert.rejects(() => service.importTrustedSigningKey(other.privateKeyPem), /不能导入私钥/);
    await assert.rejects(() => service.importTrustedSigningKey("invalid"), /格式无效/);
    await assert.rejects(() => service.importTrustedSigningKey(local.publicKeyPem), /当前实例签名公钥/);

    const imported = await service.importTrustedSigningKey(other.publicKeyPem, "  生产实例A  ");
    assert.equal(imported.keyId, other.keyId);
    assert.equal(imported.remark, "生产实例A");
    const trustedRow = rows.find(row => row.keyId === other.keyId);
    assert.ok(trustedRow);
    assert.ok(!trustedRow.encryptedPrivateKey, "其他实例公钥行不应保存私钥密文");
    assert.equal(trustedRow.remark, "生产实例A");

    const list = await service.listSigningKeys();
    assert.equal(list.imported.length, 1);
    assert.equal(list.imported[0].keyId, other.keyId);
    assert.equal(list.imported[0].remark, "生产实例A");
    const trusted = await service.getTrustedPublicKeys();
    assert.equal(trusted.length, 2);
    assert.equal(trusted.includes(other.publicKeyPem), true);

    const updated = await service.updateTrustedSigningKeyRemark(other.keyId, "备用实例A");
    assert.equal(updated.remark, "备用实例A");
    const afterUpdate = await service.listSigningKeys();
    assert.equal(afterUpdate.imported[0].remark, "备用实例A");
    await assert.rejects(() => service.updateTrustedSigningKeyRemark("0".repeat(32), "x"), /信任的签名公钥不存在/);
    await assert.rejects(() => service.updateTrustedSigningKeyRemark(other.keyId, "x".repeat(201)), /不能超过200/);

    const manifest = createManifest();
    manifest.signature = await service.signManifest(manifest);
    assert.equal(verifyBackupManifestSignature(manifest, [local.publicKeyPem]).verified, true);

    const removed = await service.removeTrustedSigningKey(other.keyId);
    assert.equal(removed, true);
    const after = await service.listSigningKeys();
    assert.equal(after.imported.length, 0);
    assert.equal(rows.filter(row => Boolean(row.encryptedPrivateKey)).length, 1, "删除信任公钥不影响本地签名密钥");
  });
});
