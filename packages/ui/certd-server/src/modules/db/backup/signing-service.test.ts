import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Encryptor, EncryptService } from "@certd/lib-server";
import { DbBackupSigningService } from "./signing-service.js";
import { buildBackupSigningKeyFromPrivate, canonicalizeManifestForSigning, createBackupSigningKey, normalizeSigningPublicKeyPem, verifyBackupManifestSignature } from "./signing.js";
import type { BackupManifest } from "./archive.js";

function createSigningServiceFixture() {
  const rows: any[] = [];
  let nextId = 1;
  const repository = {
    async find() {
      return rows.map(row => ({ ...row }));
    },
    async save(row: any) {
      if (rows.some(item => item.id !== row.id && row.localSlot != null && item.localSlot === row.localSlot)) {
        throw new Error("UNIQUE constraint failed: local_slot");
      }
      if (rows.some(item => item.id !== row.id && row.keyId && item.keyId === row.keyId)) {
        throw new Error("UNIQUE constraint failed: key_id");
      }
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
    assert.match(key.signer, /^CN=Certd Backup [0-9A-F]{8}$/);
    assert.match(key.keyId, /^[0-9a-f]{64}$/);
    assert.match(key.instanceId, /^inst-[0-9a-f]{16}$/);
    assert.equal(key.signer.endsWith(key.instanceId.slice(-8).toUpperCase()), true);
    const stored = rows.find(row => Boolean(row.encryptedPrivateKey));
    assert.ok(stored);
    assert.equal(rows.length, 1);
    assert.notEqual(stored.encryptedPrivateKey, key.privateKeyPem);
    assert.equal(String(stored.encryptedPrivateKey).includes("BEGIN PRIVATE KEY"), false);
    assert.equal(stored.publicKeyPem, key.publicKeyPem);
    assert.equal(stored.keyId, key.keyId);
    assert.equal(stored.signer, key.signer);

    const reloaded = await service.ensureSigningKey();
    assert.equal(reloaded.keyId, key.keyId);
    assert.equal(reloaded.privateKeyPem, key.privateKeyPem);
    assert.equal(reloaded.instanceId, key.instanceId);
    assert.equal(reloaded.signer, key.signer);

    const keyInfo = await service.listSigningKeys();
    assert.ok(keyInfo.local);
    assert.equal(keyInfo.local.keyId, key.keyId);
    assert.equal(keyInfo.local.publicKeyPem, key.publicKeyPem);
    assert.equal((keyInfo.local as any).privateKeyPem, undefined);
    assert.equal(JSON.stringify(keyInfo).includes("BEGIN PRIVATE KEY"), false);

    const manifest = createManifest();
    manifest.signature = await service.signManifest(manifest);
    assert.equal(manifest.signature.instance_id, key.instanceId);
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
    await assert.rejects(() => service.updateTrustedSigningKeyRemark("0".repeat(64), "x"), /信任的签名公钥不存在/);
    await assert.rejects(() => service.updateTrustedSigningKeyRemark("0".repeat(32), "x"), /指纹格式无效/);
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
  it("前端生成的加密公钥记录到公钥管理并标记本机，不参与签名校验", async () => {
    const { service, rows } = createSigningServiceFixture();
    const local = await service.ensureSigningKey();
    const encryptionPair = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    await assert.rejects(() => service.recordEncryptionPublicKey({ publicKey: local.publicKeyPem }), /当前实例签名公钥/);
    await assert.rejects(() => service.recordEncryptionPublicKey({ publicKey: encryptionPair.privateKey }), /不能上传或记录私钥/);

    const recorded = await service.recordEncryptionPublicKey({
      publicKey: encryptionPair.publicKey,
      remark: " 自动生成：2026-12-20 12:00:00 ",
    });
    assert.ok(recorded);
    assert.equal(recorded.usage, "encryption");
    assert.equal(recorded.source, "local");
    assert.equal(recorded.remark, "自动生成：2026-12-20 12:00:00");
    assert.match(recorded.signer, /^CN=Certd Backup Encryption [0-9A-F]{8}$/);
    const stored = rows.find(row => row.keyId === recorded.keyId);
    assert.equal(stored.keyUsage, "encryption");
    assert.equal(stored.localSlot, null);
    assert.equal(Boolean(stored.encryptedPrivateKey), false);

    const list = await service.listSigningKeys();
    assert.equal(list.local?.keyId, local.keyId);
    assert.equal(list.imported.length, 0);
    assert.equal(list.encryption.length, 1);
    assert.equal(list.encryption[0].keyId, recorded.keyId);
    assert.equal(list.encryption[0].remark, "自动生成：2026-12-20 12:00:00");

    const trusted = await service.getTrustedPublicKeys();
    assert.equal(trusted.includes(recorded.publicKeyPem), false, "加密公钥不能作为签名信任公钥参与校验");
    assert.equal(trusted.includes(local.publicKeyPem), true);

    const recordedAgain = await service.recordEncryptionPublicKey({ publicKey: encryptionPair.publicKey, remark: "自动生成：2026-12-20 12:05:00" });
    assert.equal(recordedAgain.keyId, recorded.keyId);
    assert.equal(recordedAgain.remark, "自动生成：2026-12-20 12:05:00");
    assert.equal((await service.listSigningKeys()).encryption.length, 1);

    const updated = await service.updateTrustedSigningKeyRemark(recorded.keyId, "备用加密公钥");
    assert.equal((updated as any).remark, "备用加密公钥");
    assert.equal((await service.listSigningKeys()).encryption[0].remark, "备用加密公钥");

    const removed = await service.removeTrustedSigningKey(recorded.keyId);
    assert.equal(removed, true);
    const afterRemove = await service.listSigningKeys();
    assert.equal(afterRemove.encryption.length, 0);
    assert.equal(afterRemove.local?.keyId, local.keyId);
  });

  it("内存保留的跨实例自动备份公钥会加入临时信任列表", async () => {
    const { service } = createSigningServiceFixture();
    const local = await service.ensureSigningKey();
    const pending = createBackupSigningKey();
    service.setPendingAutoBackupKey(pending);
    assert.equal(service.getPendingAutoBackupKey()?.keyId, pending.keyId);
    const trusted = await service.getTrustedPublicKeys();
    assert.equal(trusted.includes(pending.publicKeyPem), true);
    assert.equal(trusted.includes(local.publicKeyPem), true);
    assert.equal((await service.listSigningKeys()).local?.keyId, local.keyId);
  });

  it("两个独立服务实例并发首次生成时数据库层只保留一个本机密钥且都复用同一key_id", async () => {
    const rows: any[] = [];
    let nextId = 1;
    let waiters: Array<() => void> = [];
    const repository = {
      async find() {
        const snapshot = rows.map(row => ({ ...row }));
        if (snapshot.length === 0) {
          await new Promise<void>(resolve => {
            waiters.push(resolve);
            if (waiters.length >= 2) {
              const current = waiters;
              waiters = [];
              for (const callback of current) {
                callback();
              }
            }
          });
        }
        return snapshot;
      },
      async save(row: any) {
        if (rows.some(item => item.id !== row.id && row.localSlot != null && item.localSlot === row.localSlot)) {
          throw new Error("UNIQUE constraint failed: local_slot");
        }
        if (rows.some(item => item.id !== row.id && row.keyId && item.keyId === row.keyId)) {
          throw new Error("UNIQUE constraint failed: key_id");
        }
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
    };
    const encryptService = new EncryptService();
    encryptService.encryptor = new Encryptor(Buffer.alloc(32, 7).toString("base64"));
    const serviceA = new DbBackupSigningService();
    const serviceB = new DbBackupSigningService();
    for (const service of [serviceA, serviceB]) {
      (service as any).repository = repository;
      (service as any).encryptService = encryptService;
    }
    const [keyA, keyB] = await Promise.all([serviceA.ensureSigningKey(), serviceB.ensureSigningKey()]);
    assert.equal(keyA.keyId, keyB.keyId);
    assert.equal(keyA.privateKeyPem, keyB.privateKeyPem);
    assert.equal(keyA.instanceId, keyB.instanceId);
    assert.equal(keyA.signer, keyB.signer);
    const localRows = rows.filter(row => row.localSlot === 1 || Boolean(row.encryptedPrivateKey));
    assert.equal(localRows.length, 1);
    assert.equal(localRows[0].localSlot, 1);
    assert.equal(localRows[0].instanceId, keyA.instanceId);
  });

  it("签名公钥与私钥仅允许RSA且校验最低2048位，拒绝Ed25519签名和验签", async () => {
    const weak = crypto.generateKeyPairSync("rsa", {
      modulusLength: 1024,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    assert.throws(() => normalizeSigningPublicKeyPem(weak.publicKey), /不能低于2048位/);
    assert.throws(() => buildBackupSigningKeyFromPrivate(weak.privateKey), /不能低于2048位/);
    const strong = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    assert.ok(normalizeSigningPublicKeyPem(strong.publicKey).includes("BEGIN PUBLIC KEY"));
    assert.ok(buildBackupSigningKeyFromPrivate(strong.privateKey).keyId);
    const ed = crypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    assert.throws(() => normalizeSigningPublicKeyPem(ed.publicKey), /仅支持RSA/);
    assert.throws(() => buildBackupSigningKeyFromPrivate(ed.privateKey), /仅支持RSA/);
    const { service } = createSigningServiceFixture();
    await assert.rejects(() => service.importTrustedSigningKey(ed.publicKey), /仅支持RSA/);

    const manifest: any = createManifest();
    const edPublic = crypto.createPublicKey(ed.publicKey);
    const keyId = crypto.createHash("sha256").update(edPublic.export({ type: "spki", format: "der" })).digest("hex");
    const signatureMeta = {
      algorithm: "Ed25519",
      signer: "CN=Certd Backup 12345678",
      key_id: keyId,
      instance_id: "inst-1234567890abcdef",
      public_key_pem: ed.publicKey,
      signed_at: new Date().toISOString(),
      value: "",
    };
    const payload = Buffer.from(canonicalizeManifestForSigning({ ...manifest, signature: signatureMeta }), "utf8");
    signatureMeta.value = crypto.sign(null, payload, ed.privateKey).toString("base64");
    manifest.signature = signatureMeta;
    const state = verifyBackupManifestSignature(manifest, [ed.publicKey]);
    assert.equal(state.status, "invalid");
    assert.match(state.reason || "", /签名|算法/);
  });
});
