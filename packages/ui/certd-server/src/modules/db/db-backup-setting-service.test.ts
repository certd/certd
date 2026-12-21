import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import JSZip from "jszip";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Encryptor, EncryptService } from "@certd/lib-server";
import { DbBackupSettingService } from "./db-backup-setting-service.js";
import { leaveRestoreMaintenance, restoreMaintenance } from "./backup/maintenance.js";
import {
  DbBackupSigningService,
  buildBackupSigningKeyFromPrivate,
  canonicalizeManifestForSigning,
  createBackupArchive,
  generateBackupRsaKeyPair,
  checkBackupInstanceIdentity,
  listLocalBackupFiles,
  restoreDatabaseFromBackup,
  runLocalDatabaseBackup,
} from "./backup/index.js";

const logger = { info() {}, warn() {}, error() {} } as any;

function hasSqlite3Cli() {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    return true;
  } catch (e) {
    return false;
  }
}

function createSqliteDb(dbPath: string, value: string) {
  execFileSync("sqlite3", [dbPath, `PRAGMA journal_mode=WAL; CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, '${value}');`]);
}

function querySqlite(dbPath: string, sql: string) {
  return execFileSync("sqlite3", [dbPath, sql]).toString().trim();
}

function createTestSigningService() {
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
  encryptService.encryptor = new Encryptor(Buffer.alloc(32, 1).toString("base64"));
  const signingService = new DbBackupSigningService();
  (signingService as any).repository = repository;
  (signingService as any).encryptService = encryptService;
  return { signingService, rows, encryptService };
}

function setServiceBackupDir(service: any, initialBackupDir: string) {
  const setting = { backupDir: initialBackupDir };
  service.sysSettingsService = {
    async getSetting() {
      return { backupDir: setting.backupDir };
    },
    async saveSetting(bean: any) {
      setting.backupDir = bean.backupDir;
    },
  };
  return setting;
}

describe("DbBackupSettingService 恢复前自动加密备份", () => {
  const sqliteIt = hasSqlite3Cli() ? it : it.skip;

  sqliteIt("恢复前自动使用实例密钥对加密备份，无需生成密码且可通过内部密钥自动预览和恢复", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-service-test-"));
    try {
      const currentDb = path.join(tempDir, "current.sqlite");
      const targetDb = path.join(tempDir, "target.sqlite");
      const backupDir = path.join(tempDir, "backups");
      const dataDir = path.join(tempDir, "data");
      createSqliteDb(currentDb, "before-restore");
      createSqliteDb(targetDb, "target-backup");
      const { signingService } = createTestSigningService();
      const signingKey = await signingService.ensureSigningKey();

      const targetBackup = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: targetDb },
        backupDir,
        withUpload: false,
        signingKey,
        logger,
      });

      const service = new DbBackupSettingService();
      (service as any).dbAdapter = {
        getBackupConfig() {
          return { type: "sqlite", database: currentDb };
        },
      };
      service.dataDir = dataDir;
      (service as any).signingService = signingService;
      service.staticFileConfig = { dirs: { default: { dir: path.join(tempDir, "public") } } };
      setServiceBackupDir(service, backupDir);
      await fs.promises.mkdir(path.join(dataDir, "upload"), { recursive: true });
      await fs.promises.writeFile(path.join(dataDir, "upload", "keep.txt"), "upload-before-restore");

      const result: any = await service.restoreBackup({ dir: backupDir, filename: targetBackup.filename });
      assert.equal(result.instanceCheck.status, "same");
      assert.equal(result.instanceCheck.requiresConfirmation, false);
      assert.ok(result.preRestoreBackup);
      assert.equal(result.preRestoreBackup.recoverableAfterRestore, true);
      assert.equal(result.preRestoreBackup.warning, undefined);
      assert.match(result.preRestoreBackup.filename, /^Certd_db_backup_prerestore_.*-encrypt\.zip\.enc$/);
      assert.equal(result.preRestoreBackup.encryption, "key");
      assert.equal(result.signature.status, "valid");
      assert.ok(fs.existsSync(result.preRestoreBackup.path));
      assert.equal(fs.existsSync(path.join(dataDir, ".db-backup-prerestore-password")), false, "不应再生成恢复前备份随机密码文件");
      assert.equal(querySqlite(currentDb, "SELECT val FROM sample WHERE id=1"), "target-backup");

      const listed = await listLocalBackupFiles({ backupDir });
      const preItem = listed.files.find(file => file.name === result.preRestoreBackup.filename);
      assert.ok(preItem);
      assert.equal(preItem.encryption, "key");
      const serviceListed: any = await service.listFiles({ dir: backupDir });
      const preListedItem = serviceListed.files.find((file: any) => file.name === result.preRestoreBackup.filename);
      assert.equal(preListedItem.source, "local");
      assert.equal(preListedItem.backupSource, "prerestore");
      const targetListedItem = serviceListed.files.find((file: any) => file.name === targetBackup.filename);
      assert.equal(targetListedItem.source, "local");
      assert.equal(targetListedItem.backupSource, "manual");

      const preview: any = await service.previewBackup({ dir: backupDir, filename: result.preRestoreBackup.filename });
      assert.equal(preview.needCredential, false);
      assert.equal(preview.encryption, "key");
      assert.equal(preview.manifest.backup_source, "prerestore");
      assert.equal(preview.signature.status, "valid");
      assert.equal(preview.instanceCheck.status, "same");
      assert.equal(preview.instanceCheck.requiresConfirmation, false);
      assert.equal(preview.instanceCheck.currentInstanceId, signingKey.instanceId);
      assert.equal(preview.instanceCheck.backupInstanceId, signingKey.instanceId);
      assert.equal(preview.instanceCheck.currentKeyId, signingKey.keyId);
      assert.equal(preview.instanceCheck.backupKeyId, signingKey.keyId);
      assert.equal(preview.manifest.database_summary.admin_mode, "saas");
      assert.ok(preview.manifest.files.some((file: any) => /^upload-\d{8}\/keep\.txt$/.test(file.name)), "恢复前自动备份应包含上传文件");

      const checkDb = path.join(tempDir, "check.sqlite");
      execFileSync("sqlite3", [checkDb, "PRAGMA user_version=0;"]);
      const trustedSigningPublicKeys = await signingService.getTrustedPublicKeys();
      await restoreDatabaseFromBackup({
        filePath: result.preRestoreBackup.path,
        config: { type: "sqlite", database: checkDb },
        privateKey: signingKey.privateKeyPem,
        trustedSigningPublicKeys,
        currentSigningInstanceId: signingKey.instanceId,
        currentSigningKeyId: signingKey.keyId,
        logger,
      });
      assert.equal(querySqlite(checkDb, "SELECT val FROM sample WHERE id=1"), "before-restore");

      const renamedPlain = path.join(backupDir, "renamed-fake-encrypt.zip.enc");
      await fs.promises.copyFile(targetBackup.path, renamedPlain);
      await assert.rejects(() => service.prepareBackupDownload({ dir: backupDir, filename: "renamed-fake-encrypt.zip.enc" }), /未加密备份不支持/);
      const passwordBackup = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: targetDb },
        backupDir,
        withUpload: false,
        backupPassword: "export-pass",
        signingKey,
        logger,
      });
      const passwordDownload: any = await service.prepareBackupDownload({ dir: backupDir, filename: passwordBackup.filename });
      assert.equal(passwordDownload.encryption, "password");
      const keyBackup = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: targetDb },
        backupDir,
        withUpload: false,
        backupKey: signingKey.publicKeyPem,
        signingKey,
        logger,
      });
      const keyDownload: any = await service.prepareBackupDownload({ dir: backupDir, filename: keyBackup.filename });
      assert.equal(keyDownload.encryption, "key");

      await service.deleteBackupFile({ dir: backupDir, filename: passwordBackup.filename });
      assert.equal(fs.existsSync(passwordBackup.path), false);
      await assert.rejects(() => service.deleteBackupFile({ dir: backupDir, filename: "../outside.zip" }), /文件名不合法/);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("未签名旧版备份禁止恢复", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-unsigned-test-"));
    try {
      const currentDb = path.join(tempDir, "current.sqlite");
      const targetDb = path.join(tempDir, "target.sqlite");
      const backupDir = path.join(tempDir, "backups");
      const dataDir = path.join(tempDir, "data");
      createSqliteDb(currentDb, "before");
      createSqliteDb(targetDb, "backup");
      const { signingService } = createTestSigningService();
      const signingKey = await signingService.ensureSigningKey();
      const signedBackup = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: targetDb },
        backupDir,
        withUpload: false,
        signingKey,
        logger,
      });
      const archive = await JSZip.loadAsync(await fs.promises.readFile(signedBackup.path));
      const manifest = JSON.parse(await archive.file("manifest.json")!.async("string"));
      delete manifest.signature;
      archive.file("manifest.json", JSON.stringify(manifest, null, 2));
      const unsignedPath = path.join(backupDir, "unsigned_legacy.zip");
      await fs.promises.writeFile(unsignedPath, await archive.generateAsync({ type: "nodebuffer" }));
      const service = new DbBackupSettingService();
      (service as any).dbAdapter = { getBackupConfig: () => ({ type: "sqlite", database: currentDb }) };
      (service as any).signingService = signingService;
      service.dataDir = dataDir;
      setServiceBackupDir(service, backupDir);
      const preview: any = await service.previewBackup({ dir: backupDir, filename: "unsigned_legacy.zip" });
      assert.equal(preview.signature.status, "unsigned");
      const unsignedListed: any = await service.listFiles({ dir: backupDir });
      assert.equal(unsignedListed.files.find((file: any) => file.name === "unsigned_legacy.zip").source, "unknown");
      await assert.rejects(() => service.restoreBackup({ dir: backupDir, filename: "unsigned_legacy.zip" }), /缺少数字签名/);
      assert.equal(querySqlite(currentDb, "SELECT val FROM sample WHERE id=1"), "before");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("不同实例签名默认互不信任，可导出公钥并导入信任后恢复", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-trust-test-"));
    try {
      const sourceDb = path.join(tempDir, "source.sqlite");
      const currentDb = path.join(tempDir, "current.sqlite");
      const backupDir = path.join(tempDir, "backups");
      const targetDataDir = path.join(tempDir, "data-b");
      createSqliteDb(sourceDb, "from-instance-a");
      createSqliteDb(currentDb, "instance-b-before");

      const signingServiceA = createTestSigningService().signingService;
      const signingServiceB = createTestSigningService().signingService;
      const signingKeyA = await signingServiceA.ensureSigningKey();
      const sourceBackup = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: sourceDb },
        backupDir,
        withUpload: false,
        signingKey: signingKeyA,
        logger,
      });

      const serviceB = new DbBackupSettingService();
      (serviceB as any).dbAdapter = { getBackupConfig: () => ({ type: "sqlite", database: currentDb }) };
      (serviceB as any).signingService = signingServiceB;
      serviceB.dataDir = targetDataDir;
      setServiceBackupDir(serviceB, backupDir);
      const initialKeys = await serviceB.getSigningKeys();
      assert.equal(initialKeys.local, null, "首次备份前不生成实例签名密钥");
      assert.equal(initialKeys.imported.length, 0);

      const untrustedPreview: any = await serviceB.previewBackup({ dir: backupDir, filename: sourceBackup.filename });
      assert.equal(untrustedPreview.signature.status, "untrusted");
      assert.equal(untrustedPreview.signature.publicKeyPem, signingKeyA.publicKeyPem);
      assert.equal(untrustedPreview.signature.signatureSource, undefined);
      const untrustedListed: any = await serviceB.listFiles({ dir: backupDir });
      assert.equal(untrustedListed.files.find((file: any) => file.name === sourceBackup.filename).source, "unknown");
      await assert.rejects(() => serviceB.restoreBackup({ dir: backupDir, filename: sourceBackup.filename }), /公钥不受信任/);

      await assert.rejects(() => serviceB.importTrustedSigningKey({ publicKey: signingKeyA.privateKeyPem }), /不能导入私钥/);
      await assert.rejects(() => serviceB.importTrustedSigningKey({ publicKey: "invalid" }), /格式无效/);
      const imported = await serviceB.importTrustedSigningKey({ publicKey: signingKeyA.publicKeyPem, remark: "实例A" });
      assert.equal(imported.importedKey.keyId, signingKeyA.keyId);
      assert.equal(imported.importedKey.remark, "实例A");
      assert.equal(imported.imported.some((item: any) => item.keyId === signingKeyA.keyId && item.remark === "实例A"), true);
      assert.equal(imported.local, null);
      const updatedKeys = await serviceB.updateTrustedSigningKeyRemark({ keyId: signingKeyA.keyId, remark: "实例A-生产" });
      assert.equal(updatedKeys.updatedKey.remark, "实例A-生产");
      assert.equal(updatedKeys.imported.some((item: any) => item.keyId === signingKeyA.keyId && item.remark === "实例A-生产"), true);

      const trustedPreviewNoLocalKey: any = await serviceB.previewBackup({ dir: backupDir, filename: sourceBackup.filename });
      assert.equal(trustedPreviewNoLocalKey.signature.status, "valid");
      assert.equal(trustedPreviewNoLocalKey.instanceCheck.status, "unknown");
      assert.equal(trustedPreviewNoLocalKey.instanceCheck.requiresConfirmation, true);
      assert.equal(trustedPreviewNoLocalKey.instanceCheck.currentKeyId, undefined);
      assert.equal(trustedPreviewNoLocalKey.instanceCheck.backupKeyId, signingKeyA.keyId);
      await assert.rejects(() => serviceB.restoreBackup({ dir: backupDir, filename: sourceBackup.filename }), /无法确认备份来源或当前实例身份/);
      assert.equal(querySqlite(currentDb, "SELECT val FROM sample WHERE id=1"), "instance-b-before");

      const signingKeyB = await signingServiceB.ensureSigningKey();
      const trustedPreview: any = await serviceB.previewBackup({ dir: backupDir, filename: sourceBackup.filename });
      assert.equal(trustedPreview.signature.status, "valid");
      assert.equal(trustedPreview.instanceCheck.status, "different");
      assert.equal(trustedPreview.instanceCheck.requiresConfirmation, true);
      assert.equal(trustedPreview.instanceCheck.currentInstanceId, signingKeyB.instanceId);
      assert.equal(trustedPreview.instanceCheck.backupInstanceId, signingKeyA.instanceId);
      assert.equal(trustedPreview.instanceCheck.backupKeyId, signingKeyA.keyId);
      const trustedListed: any = await serviceB.listFiles({ dir: backupDir });
      assert.equal(trustedListed.files.find((file: any) => file.name === sourceBackup.filename).source, "trusted");
      await assert.rejects(
        () =>
          serviceB.restoreBackup({
            dir: backupDir,
            filename: sourceBackup.filename,
            acceptInstanceMismatchRisk: false,
            sameInstance: true,
            instanceCheck: { status: "same", requiresConfirmation: false },
          } as any),
        /备份来自其他实例/
      );
      assert.equal(querySqlite(currentDb, "SELECT val FROM sample WHERE id=1"), "instance-b-before");
      const restored: any = await serviceB.restoreBackup({ dir: backupDir, filename: sourceBackup.filename, acceptInstanceMismatchRisk: true });
      assert.equal(restored.signature.status, "valid");
      assert.equal(restored.instanceCheck.status, "different");
      assert.equal(restored.pendingAutoBackupKeyInMemory, true);
      assert.equal((serviceB as any).signingService.getPendingAutoBackupKey()?.keyId, signingKeyB.keyId);
      assert.ok(restored.preRestoreBackup);
      assert.equal(restored.preRestoreBackup.recoverableAfterRestore, false);
      assert.equal(restored.preRestoreBackup.pendingAutoBackupKeyInMemory, true);
      assert.match(restored.preRestoreBackup.warning, /系统加密密钥可能已被源实例数据库覆盖/);
      assert.match(restored.preRestoreBackup.warning, /可能无法再由恢复后的数据库中的密钥解密/);
      assert.match(restored.preRestoreBackup.warning, /临时载入当前进程内存/);
      assert.equal(querySqlite(currentDb, "SELECT val FROM sample WHERE id=1"), "from-instance-a");

      const removed = await serviceB.deleteTrustedSigningKey({ keyId: signingKeyA.keyId });
      assert.equal(removed.imported.length, 0);
      const afterRemovePreview: any = await serviceB.previewBackup({ dir: backupDir, filename: sourceBackup.filename });
      assert.equal(afterRemovePreview.signature.status, "untrusted");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("禁止将备份写入网站公开静态目录或上传公开目录", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-public-test-"));
    try {
      const publicDir = path.join(tempDir, "public");
      await fs.promises.mkdir(publicDir, { recursive: true });
      const uploadPublicDir = path.join(tempDir, "data", "upload", "public");
      await fs.promises.mkdir(uploadPublicDir, { recursive: true });
      const service = new DbBackupSettingService();
      (service as any).dbAdapter = { getBackupConfig: () => ({ type: "sqlite", database: path.join(tempDir, "db.sqlite") }) };
      service.dataDir = path.join(tempDir, "data");
      service.staticFileConfig = { dirs: { default: { dir: publicDir } } };
      await assert.rejects(() => service.validateBackupDir(publicDir), /不能位于网站公开静态目录/);
      await assert.rejects(() => service.validateBackupDir(path.join(publicDir, "sub")), /不能位于网站公开静态目录/);
      await assert.rejects(() => service.validateBackupDir(path.join(tempDir, "data", "upload")), /不能位于网站公开静态目录/);
      await assert.rejects(() => service.listFiles({ dir: publicDir }), /不能位于网站公开静态目录/);
      const safeDir = await service.validateBackupDir("certd_backup");
      assert.equal(safeDir, path.resolve(process.cwd(), "data", "certd_backup"));
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("实例身份检查区分同实例、不同实例、密钥变化和身份未知", () => {
    const current = { instanceId: "inst-aaaaaaaaaaaaaaaa", keyId: "key-a" };
    assert.deepEqual(checkBackupInstanceIdentity({ current, signature: { instance_id: current.instanceId, key_id: current.keyId } }), {
      status: "same",
      currentInstanceId: current.instanceId,
      backupInstanceId: current.instanceId,
      currentKeyId: current.keyId,
      backupKeyId: current.keyId,
      requiresConfirmation: false,
    });
    assert.equal(checkBackupInstanceIdentity({ current, signature: { instance_id: "inst-bbbbbbbbbbbbbbbb", key_id: current.keyId } }).status, "different");
    assert.equal(checkBackupInstanceIdentity({ current, signature: { instance_id: current.instanceId, key_id: "key-b" } }).status, "key_changed");
    assert.equal(checkBackupInstanceIdentity({ current: null, signature: { instance_id: current.instanceId, key_id: current.keyId } }).status, "unknown");
    const legacy = checkBackupInstanceIdentity({ current, signature: { key_id: current.keyId } });
    assert.equal(legacy.status, "unknown");
    assert.equal(legacy.requiresConfirmation, true);
    assert.equal(legacy.backupInstanceId, undefined);
  });

  sqliteIt("相同 instance_id 但不同 key_id 显示密钥变化并要求确认", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-key-changed-test-"));
    try {
      const sourceDb = path.join(tempDir, "source.sqlite");
      const currentDb = path.join(tempDir, "current.sqlite");
      const backupDir = path.join(tempDir, "backups");
      createSqliteDb(sourceDb, "rotated-key-backup");
      createSqliteDb(currentDb, "before-restore");
      const { signingService } = createTestSigningService();
      const currentKey = await signingService.ensureSigningKey();
      const pair = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const rotatedKey = buildBackupSigningKeyFromPrivate(pair.privateKey, currentKey.signer, currentKey.instanceId);
      const sourceBackup = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: sourceDb },
        backupDir,
        withUpload: false,
        signingKey: rotatedKey,
        logger,
      });
      const service = new DbBackupSettingService();
      (service as any).dbAdapter = { getBackupConfig: () => ({ type: "sqlite", database: currentDb }) };
      (service as any).signingService = signingService;
      service.dataDir = path.join(tempDir, "data");
      setServiceBackupDir(service, backupDir);
      await service.importTrustedSigningKey({ publicKey: rotatedKey.publicKeyPem, remark: "旧密钥" });
      const preview: any = await service.previewBackup({ dir: backupDir, filename: sourceBackup.filename });
      assert.equal(preview.signature.status, "valid");
      assert.equal(preview.instanceCheck.status, "key_changed");
      assert.equal(preview.instanceCheck.requiresConfirmation, true);
      assert.equal(preview.instanceCheck.currentInstanceId, currentKey.instanceId);
      assert.equal(preview.instanceCheck.backupInstanceId, currentKey.instanceId);
      assert.notEqual(preview.instanceCheck.currentKeyId, preview.instanceCheck.backupKeyId);
      await assert.rejects(() => service.restoreBackup({ dir: backupDir, filename: sourceBackup.filename }), /同实例但签名密钥已变化/);
      assert.equal(querySqlite(currentDb, "SELECT val FROM sample WHERE id=1"), "before-restore");
      const restored: any = await service.restoreBackup({ dir: backupDir, filename: sourceBackup.filename, acceptInstanceMismatchRisk: true });
      assert.equal(restored.instanceCheck.status, "key_changed");
      assert.equal(querySqlite(currentDb, "SELECT val FROM sample WHERE id=1"), "rotated-key-backup");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("跨实例恢复失败时当前请求仍可使用内存私钥回滚恢复前备份", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-cross-fail-rollback-test-"));
    try {
      const currentDb = path.join(tempDir, "current.sqlite");
      const backupDir = path.join(tempDir, "backups");
      createSqliteDb(currentDb, "instance-b-before");
      const { signingService } = createTestSigningService();
      const keyB = await signingService.ensureSigningKey();
      const otherSigning = createTestSigningService().signingService;
      const keyA = await otherSigning.ensureSigningKey();
      await fs.promises.mkdir(backupDir, { recursive: true });
      const invalidDump = path.join(tempDir, "invalid.sqlite");
      await fs.promises.writeFile(invalidDump, "this is not a sqlite database");
      const badBackupPath = path.join(backupDir, "bad-cross-instance.zip");
      await createBackupArchive({
        dumpPath: invalidDump,
        dumpFilename: "dump.sqlite",
        dbType: "sqlite",
        outputZipPath: badBackupPath,
        withUpload: false,
        signingKey: keyA,
        logger,
      });
      const service = new DbBackupSettingService();
      (service as any).dbAdapter = { getBackupConfig: () => ({ type: "sqlite", database: currentDb }) };
      (service as any).signingService = signingService;
      service.dataDir = path.join(tempDir, "data");
      setServiceBackupDir(service, backupDir);
      await service.importTrustedSigningKey({ publicKey: keyA.publicKeyPem, remark: "A" });
      let error: any;
      try {
        await service.restoreBackup({ dir: backupDir, filename: "bad-cross-instance.zip", acceptInstanceMismatchRisk: true });
      } catch (e) {
        error = e;
      }
      assert.ok(error);
      assert.match(String(error.message), /SQLite备份文件格式无效/);
      assert.equal(String(error.message).includes("自动回滚失败"), false);
      assert.equal(querySqlite(currentDb, "SELECT val FROM sample WHERE id=1"), "instance-b-before");
      const files = await fs.promises.readdir(backupDir);
      assert.ok(files.some(name => /^Certd_db_backup_prerestore_.*-encrypt\.zip\.enc$/.test(name)), "跨实例恢复失败后应保留恢复前自动备份");
      assert.equal(keyB.keyId, (await signingService.loadExistingSigningKey())?.keyId);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("连续多次跨实例恢复会重载运行时密钥并保留多把自动备份密钥", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-multi-restore-test-"));
    try {
      const dbB = path.join(tempDir, "b.sqlite");
      const dbA = path.join(tempDir, "a.sqlite");
      const dbC = path.join(tempDir, "c.sqlite");
      const backupDir = path.join(tempDir, "backups");
      createSqliteDb(dbB, "current-b");
      createSqliteDb(dbA, "restore-a");
      createSqliteDb(dbC, "restore-c");
      const fixtureA = createTestSigningService();
      const fixtureB = createTestSigningService();
      const fixtureC = createTestSigningService();
      const keyA = await fixtureA.signingService.ensureSigningKey();
      const keyB = await fixtureB.signingService.ensureSigningKey();
      const keyC = await fixtureC.signingService.ensureSigningKey();
      const backupA = await runLocalDatabaseBackup({ config: { type: "sqlite", database: dbA }, backupDir, withUpload: false, signingKey: keyA, logger });
      const backupC = await runLocalDatabaseBackup({ config: { type: "sqlite", database: dbC }, backupDir, withUpload: false, signingKey: keyC, logger });
      const service = new DbBackupSettingService();
      (service as any).dbAdapter = { getBackupConfig: () => ({ type: "sqlite", database: dbB }) };
      (service as any).signingService = fixtureB.signingService;
      service.dataDir = path.join(tempDir, "data");
      setServiceBackupDir(service, backupDir);
      let reloadCount = 0;
      let encryptInitCount = 0;
      (service as any).sysSettingsService.reloadSettings = async () => {
        reloadCount++;
      };
      (service as any).sysSettingsService.backupSecret = async () => {};
      (service as any).encryptService = {
        async doInit() {
          encryptInitCount++;
        },
      };
      await service.importTrustedSigningKey({ publicKey: keyA.publicKeyPem, remark: "A" });
      const first: any = await service.restoreBackup({ dir: backupDir, filename: backupA.filename, acceptInstanceMismatchRisk: true });
      assert.equal(first.pendingAutoBackupKeyInMemory, true);
      assert.equal(first.pendingAutoBackupKeyCount, 1);
      assert.equal(fixtureB.signingService.getPendingAutoBackupKey()?.keyId, keyB.keyId);
      assert.equal(querySqlite(dbB, "SELECT val FROM sample WHERE id=1"), "restore-a");
      assert.equal(reloadCount, 1);
      assert.equal(encryptInitCount, 1);

      // 模拟 A 数据库覆盖 B 数据库后，本机签名密钥记录变为 A
      fixtureB.rows.splice(0, fixtureB.rows.length, ...fixtureA.rows.map(row => ({ ...row })));
      await service.importTrustedSigningKey({ publicKey: keyC.publicKeyPem, remark: "C" });
      const second: any = await service.restoreBackup({ dir: backupDir, filename: backupC.filename, acceptInstanceMismatchRisk: true });
      assert.equal(second.instanceCheck.status, "different");
      assert.equal(second.pendingAutoBackupKeyInMemory, true);
      assert.equal(second.pendingAutoBackupKeyCount, 2);
      const pendingKeys = fixtureB.signingService.getPendingAutoBackupKeys();
      assert.deepEqual(
        pendingKeys.map(item => item.keyId).sort(),
        [keyA.keyId, keyB.keyId].sort()
      );
      assert.equal(querySqlite(dbB, "SELECT val FROM sample WHERE id=1"), "restore-c");
      assert.equal(reloadCount, 2);
      assert.equal(encryptInitCount, 2);
      const trustedAfter = await fixtureB.signingService.getTrustedPublicKeys();
      assert.equal(trustedAfter.includes(keyB.publicKeyPem), true);
      assert.equal(trustedAfter.includes(keyA.publicKeyPem), true);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("跨实例恢复成功前后重启行为符合内存密钥保留与销毁提示", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-restart-behavior-test-"));
    try {
      const sourceDb = path.join(tempDir, "source.sqlite");
      const currentDb = path.join(tempDir, "current.sqlite");
      const backupDir = path.join(tempDir, "backups");
      createSqliteDb(sourceDb, "from-a");
      createSqliteDb(currentDb, "from-b");
      const fixtureA = createTestSigningService();
      const fixtureB = createTestSigningService();
      const keyA = await fixtureA.signingService.ensureSigningKey();
      const keyB = await fixtureB.signingService.ensureSigningKey();
      const backupA = await runLocalDatabaseBackup({ config: { type: "sqlite", database: sourceDb }, backupDir, withUpload: false, signingKey: keyA, logger });
      const service = new DbBackupSettingService();
      (service as any).dbAdapter = { getBackupConfig: () => ({ type: "sqlite", database: currentDb }) };
      (service as any).signingService = fixtureB.signingService;
      service.dataDir = path.join(tempDir, "data");
      setServiceBackupDir(service, backupDir);
      await service.importTrustedSigningKey({ publicKey: keyA.publicKeyPem, remark: "A" });
      const restored: any = await service.restoreBackup({ dir: backupDir, filename: backupA.filename, acceptInstanceMismatchRisk: true });
      const preRestoreFilename = restored.preRestoreBackup.filename;
      assert.equal(restored.pendingAutoBackupKeyInMemory, true);
      // 模拟恢复 A 数据库后签名密钥表被 A 覆盖
      fixtureB.rows.splice(0, fixtureB.rows.length, ...fixtureA.rows.map(row => ({ ...row })));
      // 重启前：内存中保留 B 自动备份密钥，可继续解密恢复前备份
      const previewBeforeRestart: any = await service.previewBackup({ dir: backupDir, filename: preRestoreFilename });
      assert.equal(previewBeforeRestart.needCredential, false);
      assert.equal(previewBeforeRestart.signature.status, "valid");
      assert.equal(previewBeforeRestart.instanceCheck.status, "different");
      // 模拟重启：新服务实例没有 pending 内存密钥，恢复前备份需手动提供私钥
      const restartFixture = createTestSigningService();
      restartFixture.rows.splice(0, restartFixture.rows.length, ...fixtureB.rows.map(row => ({ ...row })));
      assert.equal(restartFixture.signingService.getPendingAutoBackupKeys().length, 0);
      const restartedService = new DbBackupSettingService();
      (restartedService as any).dbAdapter = { getBackupConfig: () => ({ type: "sqlite", database: currentDb }) };
      (restartedService as any).signingService = restartFixture.signingService;
      restartedService.dataDir = path.join(tempDir, "data");
      setServiceBackupDir(restartedService, backupDir);
      const previewAfterRestart: any = await restartedService.previewBackup({ dir: backupDir, filename: preRestoreFilename });
      assert.equal(previewAfterRestart.needCredential, true);
      assert.equal(previewAfterRestart.encryption, "key");
      assert.equal(keyB.keyId !== keyA.keyId, true);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("新建实例没有签名密钥时可确认风险后恢复旧备份并保留内存自动备份密钥", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-fresh-instance-test-"));
    try {
      const sourceDb = path.join(tempDir, "old.sqlite");
      const currentDb = path.join(tempDir, "fresh.sqlite");
      const backupDir = path.join(tempDir, "backups");
      createSqliteDb(sourceDb, "old-instance-data");
      createSqliteDb(currentDb, "fresh-instance-data");
      const oldSigning = createTestSigningService().signingService;
      const oldKey = await oldSigning.ensureSigningKey();
      const backup = await runLocalDatabaseBackup({ config: { type: "sqlite", database: sourceDb }, backupDir, withUpload: false, signingKey: oldKey, logger });
      const freshSigning = createTestSigningService().signingService;
      const service = new DbBackupSettingService();
      (service as any).dbAdapter = { getBackupConfig: () => ({ type: "sqlite", database: currentDb }) };
      (service as any).signingService = freshSigning;
      service.dataDir = path.join(tempDir, "data");
      setServiceBackupDir(service, backupDir);
      await service.importTrustedSigningKey({ publicKey: oldKey.publicKeyPem, remark: "旧实例" });
      const preview: any = await service.previewBackup({ dir: backupDir, filename: backup.filename });
      assert.equal(preview.signature.status, "valid");
      assert.equal(preview.instanceCheck.status, "unknown");
      assert.equal(preview.instanceCheck.requiresConfirmation, true);
      assert.equal(preview.instanceCheck.currentKeyId, undefined);
      await assert.rejects(() => service.restoreBackup({ dir: backupDir, filename: backup.filename }), /无法确认备份来源或当前实例身份/);
      const restored: any = await service.restoreBackup({ dir: backupDir, filename: backup.filename, acceptInstanceMismatchRisk: true });
      assert.equal(restored.instanceCheck.status, "unknown");
      assert.equal(restored.pendingAutoBackupKeyInMemory, true);
      assert.equal(restored.preRestoreBackup.recoverableAfterRestore, false);
      assert.ok(freshSigning.getPendingAutoBackupKey());
      assert.equal(querySqlite(currentDb, "SELECT val FROM sample WHERE id=1"), "old-instance-data");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("旧备份没有 instance_id 时返回身份未知并要求确认", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-legacy-instance-test-"));
    try {
      const sourceDb = path.join(tempDir, "source.sqlite");
      const currentDb = path.join(tempDir, "current.sqlite");
      const backupDir = path.join(tempDir, "backups");
      createSqliteDb(sourceDb, "legacy-backup");
      createSqliteDb(currentDb, "before-restore");
      const { signingService } = createTestSigningService();
      const key = await signingService.ensureSigningKey();
      const backup = await runLocalDatabaseBackup({ config: { type: "sqlite", database: sourceDb }, backupDir, withUpload: false, signingKey: key, logger });
      const zip = await JSZip.loadAsync(await fs.promises.readFile(backup.path));
      const manifest = JSON.parse(await zip.file("manifest.json")!.async("string"));
      const signatureMeta: any = {
        algorithm: "RSA-SHA256",
        signer: key.signer,
        key_id: key.keyId,
        public_key_pem: key.publicKeyPem,
        signed_at: new Date().toISOString(),
        value: "",
      };
      const payload = Buffer.from(canonicalizeManifestForSigning({ ...manifest, signature: signatureMeta }), "utf8");
      signatureMeta.value = crypto.sign("sha256", payload, crypto.createPrivateKey(key.privateKeyPem)).toString("base64");
      manifest.signature = signatureMeta;
      zip.file("manifest.json", JSON.stringify(manifest, null, 2));
      const legacyPath = path.join(backupDir, "legacy-without-instance.zip");
      await fs.promises.writeFile(legacyPath, await zip.generateAsync({ type: "nodebuffer" }));

      const service = new DbBackupSettingService();
      (service as any).dbAdapter = { getBackupConfig: () => ({ type: "sqlite", database: currentDb }) };
      (service as any).signingService = signingService;
      service.dataDir = path.join(tempDir, "data");
      setServiceBackupDir(service, backupDir);
      const preview: any = await service.previewBackup({ dir: backupDir, filename: "legacy-without-instance.zip" });
      assert.equal(preview.signature.status, "valid");
      assert.equal(preview.instanceCheck.status, "unknown");
      assert.equal(preview.instanceCheck.requiresConfirmation, true);
      assert.equal(preview.instanceCheck.backupInstanceId, undefined);
      assert.equal(preview.instanceCheck.backupKeyId, key.keyId);
      await assert.rejects(() => service.restoreBackup({ dir: backupDir, filename: "legacy-without-instance.zip" }), /无法确认备份来源或当前实例身份/);
      assert.equal(querySqlite(currentDb, "SELECT val FROM sample WHERE id=1"), "before-restore");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("预览后替换备份文件时后端重新校验实例身份并拒绝绕过", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-recheck-test-"));
    try {
      const dbA = path.join(tempDir, "a.sqlite");
      const dbB = path.join(tempDir, "b.sqlite");
      const backupDir = path.join(tempDir, "backups");
      createSqliteDb(dbA, "from-a");
      createSqliteDb(dbB, "from-b");
      const signingServiceA = createTestSigningService().signingService;
      const signingServiceB = createTestSigningService().signingService;
      const keyA = await signingServiceA.ensureSigningKey();
      const keyB = await signingServiceB.ensureSigningKey();
      const backupA = await runLocalDatabaseBackup({ config: { type: "sqlite", database: dbA }, backupDir, withUpload: false, signingKey: keyA, logger });
      const backupB = await runLocalDatabaseBackup({ config: { type: "sqlite", database: dbB }, backupDir, withUpload: false, signingKey: keyB, logger });
      const service = new DbBackupSettingService();
      (service as any).dbAdapter = { getBackupConfig: () => ({ type: "sqlite", database: dbB }) };
      (service as any).signingService = signingServiceB;
      service.dataDir = path.join(tempDir, "data");
      setServiceBackupDir(service, backupDir);
      await service.importTrustedSigningKey({ publicKey: keyA.publicKeyPem, remark: "A" });
      const preview: any = await service.previewBackup({ dir: backupDir, filename: backupB.filename });
      assert.equal(preview.instanceCheck.status, "same");
      // 用户预览并确认同实例后，替换为其他实例的备份文件
      await fs.promises.copyFile(backupA.path, backupB.path);
      await assert.rejects(() => service.restoreBackup({ dir: backupDir, filename: backupB.filename, acceptInstanceMismatchRisk: false }), /备份来自其他实例/);
      assert.equal(querySqlite(dbB, "SELECT val FROM sample WHERE id=1"), "from-b");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("覆盖恢复上传文件第N个文件发布失败时数据库与上传目录均保持操作前状态", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-upload-rollback-test-"));
    try {
      const currentDb = path.join(tempDir, "current.sqlite");
      await fs.promises.writeFile(currentDb, "before-restore-database");
      const dataDir = path.join(tempDir, "data");
      const currentUpload = path.join(dataDir, "upload");
      await fs.promises.mkdir(path.join(currentUpload, "conflict"), { recursive: true });
      await fs.promises.writeFile(path.join(currentUpload, "keep.txt"), "keep-before");
      const sourceUpload = path.join(tempDir, "source-upload");
      await fs.promises.mkdir(sourceUpload, { recursive: true });
      await fs.promises.writeFile(path.join(sourceUpload, "a.txt"), "new-a");
      await fs.promises.writeFile(path.join(sourceUpload, "conflict"), "new-file-conflict");
      const dumpPath = path.join(tempDir, "dump.sqlite");
      await fs.promises.writeFile(dumpPath, "not-sqlite-but-not-reached");
      const backupDir = path.join(tempDir, "backups");
      await fs.promises.mkdir(backupDir, { recursive: true });
      const { signingService } = createTestSigningService();
      const key = await signingService.ensureSigningKey();
      const zipPath = path.join(backupDir, "upload-failure.zip");
      await createBackupArchive({
        dumpPath,
        dumpFilename: "dump.sqlite",
        dbType: "sqlite",
        outputZipPath: zipPath,
        uploadDir: sourceUpload,
        withUpload: true,
        signingKey: key,
        logger,
      });
      const service = new DbBackupSettingService();
      (service as any).dbAdapter = { getBackupConfig: () => ({ type: "sqlite", database: currentDb }) };
      (service as any).signingService = signingService;
      service.dataDir = dataDir;
      setServiceBackupDir(service, backupDir);
      await assert.rejects(() => service.restoreBackup({ dir: backupDir, filename: "upload-failure.zip", overwriteUploads: true }), /上传文件|EISDIR|目标|不合法/);
      assert.equal(await fs.promises.readFile(currentDb, "utf8"), "before-restore-database");
      assert.equal(await fs.promises.readFile(path.join(currentUpload, "keep.txt"), "utf8"), "keep-before");
      assert.equal((await fs.promises.lstat(path.join(currentUpload, "conflict"))).isDirectory(), true);
      await assert.rejects(() => fs.promises.access(path.join(currentUpload, "a.txt")));
      const dataEntries = await fs.promises.readdir(dataDir);
      assert.equal(dataEntries.some(name => name.startsWith(".upload-restore-")), false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("恢复前目录写入探测失败时拒绝恢复且不修改数据库与上传目录", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-preflight-test-"));
    try {
      const currentDb = path.join(tempDir, "current.sqlite");
      await fs.promises.writeFile(currentDb, "before-preflight-database");
      const sourceUpload = path.join(tempDir, "source-upload");
      await fs.promises.mkdir(sourceUpload, { recursive: true });
      await fs.promises.writeFile(path.join(sourceUpload, "upload.txt"), "new-upload");
      const dumpPath = path.join(tempDir, "dump.sqlite");
      await fs.promises.writeFile(dumpPath, "dummy-dump");
      const backupDir = path.join(tempDir, "backups");
      await fs.promises.mkdir(backupDir, { recursive: true });
      const { signingService } = createTestSigningService();
      const key = await signingService.ensureSigningKey();
      await createBackupArchive({
        dumpPath,
        dumpFilename: "dump.sqlite",
        dbType: "sqlite",
        outputZipPath: path.join(backupDir, "preflight.zip"),
        uploadDir: sourceUpload,
        withUpload: true,
        signingKey: key,
        logger,
      });
      const dataDir = path.join(tempDir, "data");
      await fs.promises.mkdir(path.join(dataDir, "upload"), { recursive: true });
      await fs.promises.writeFile(path.join(dataDir, "upload", "keep.txt"), "keep");
      const service = new DbBackupSettingService();
      (service as any).dbAdapter = { getBackupConfig: () => ({ type: "sqlite", database: currentDb }) };
      (service as any).signingService = signingService;
      service.dataDir = dataDir;
      setServiceBackupDir(service, backupDir);
      const originalStatfs = fs.promises.statfs;
      (fs.promises as any).statfs = async () => ({ bavail: 0, bfree: 0, bsize: 4096 });
      try {
        await assert.rejects(() => service.restoreBackup({ dir: backupDir, filename: "preflight.zip", overwriteUploads: true }), /磁盘空间不足/);
      } finally {
        (fs.promises as any).statfs = originalStatfs;
      }
      assert.equal(await fs.promises.readFile(currentDb, "utf8"), "before-preflight-database");
      assert.equal(await fs.promises.readFile(path.join(dataDir, "upload", "keep.txt"), "utf8"), "keep");
      assert.equal((await fs.promises.readdir(dataDir)).some(name => name.startsWith(".certd-restore-probe")), false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("覆盖恢复时拒绝上传目录中的符号链接且不修改数据库", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-upload-symlink-test-"));
    try {
      const currentDb = path.join(tempDir, "current.sqlite");
      await fs.promises.writeFile(currentDb, "before-symlink-restore");
      const dataDir = path.join(tempDir, "data");
      const currentUpload = path.join(dataDir, "upload");
      await fs.promises.mkdir(currentUpload, { recursive: true });
      const outsideDir = path.join(tempDir, "outside");
      await fs.promises.mkdir(outsideDir, { recursive: true });
      await fs.promises.symlink(outsideDir, path.join(currentUpload, "linked-dir"));
      const sourceUpload = path.join(tempDir, "source-upload");
      await fs.promises.mkdir(sourceUpload, { recursive: true });
      await fs.promises.writeFile(path.join(sourceUpload, "a.txt"), "new");
      const dumpPath = path.join(tempDir, "dump.sqlite");
      await fs.promises.writeFile(dumpPath, "dummy-dump");
      const backupDir = path.join(tempDir, "backups");
      await fs.promises.mkdir(backupDir, { recursive: true });
      const { signingService } = createTestSigningService();
      const key = await signingService.ensureSigningKey();
      await createBackupArchive({
        dumpPath,
        dumpFilename: "dump.sqlite",
        dbType: "sqlite",
        outputZipPath: path.join(backupDir, "symlink.zip"),
        uploadDir: sourceUpload,
        withUpload: true,
        signingKey: key,
        logger,
      });
      const service = new DbBackupSettingService();
      (service as any).dbAdapter = { getBackupConfig: () => ({ type: "sqlite", database: currentDb }) };
      (service as any).signingService = signingService;
      service.dataDir = dataDir;
      setServiceBackupDir(service, backupDir);
      await assert.rejects(() => service.restoreBackup({ dir: backupDir, filename: "symlink.zip", overwriteUploads: true }), /符号链接/);
      assert.equal(await fs.promises.readFile(currentDb, "utf8"), "before-symlink-restore");
      assert.equal((await fs.promises.lstat(path.join(currentUpload, "linked-dir"))).isSymbolicLink(), true);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("删除接口只操作服务端配置的备份目录并校验目标文件确实是备份文件", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-delete-security-test-"));
    try {
      const configuredDir = path.join(tempDir, "configured-backups");
      const outsideDir = path.join(tempDir, "outside");
      await fs.promises.mkdir(configuredDir, { recursive: true });
      await fs.promises.mkdir(outsideDir, { recursive: true });
      const victimPath = path.join(outsideDir, "secret.txt");
      await fs.promises.writeFile(victimPath, "do-not-delete");
      const fakeBackupPath = path.join(configuredDir, "fake.zip");
      await fs.promises.writeFile(fakeBackupPath, "not a real zip backup");
      const zip = new JSZip();
      zip.file("manifest.json", JSON.stringify({ format_version: 1, database_type: "sqlite", created_at: new Date().toISOString(), files: [] }));
      const validBackupPath = path.join(configuredDir, "valid-backup.zip");
      await fs.promises.writeFile(validBackupPath, await zip.generateAsync({ type: "nodebuffer" }));

      const service = new DbBackupSettingService();
      (service as any).dbAdapter = { getBackupConfig: () => ({ type: "sqlite", database: path.join(tempDir, "db.sqlite") }) };
      service.dataDir = path.join(tempDir, "data");
      service.staticFileConfig = { dirs: {} };
      const setting = setServiceBackupDir(service, "certd_backup");
      const saved = await service.saveBackupDir(configuredDir);
      assert.equal(saved.dir, configuredDir);
      assert.equal(setting.backupDir, configuredDir);

      await assert.rejects(() => service.deleteBackupFile({ dir: outsideDir, filename: "secret.txt" }), /只能操作当前配置备份目录/);
      assert.equal(fs.existsSync(victimPath), true);
      await assert.rejects(() => service.deleteBackupFile({ dir: configuredDir, filename: "fake.zip" }), /不是有效的备份文件/);
      assert.equal(fs.existsSync(fakeBackupPath), true);
      await service.deleteBackupFile({ dir: configuredDir, filename: "valid-backup.zip" });
      assert.equal(fs.existsSync(validBackupPath), false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("DbBackupSettingService 恢复严重故障保护", () => {
  it("恢复进入严重故障状态时保持写入保护并持久化标记，保护状态下重试成功后清除标记", async () => {
    leaveRestoreMaintenance();
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-critical-service-test-"));
    const dataDir = path.join(tempDir, "data");
    const markerPath = path.join(dataDir, ".db-restore-critical.json");
    try {
      const service = new DbBackupSettingService();
      service.dataDir = dataDir;
      (service as any).restoreBackupInternal = async () => {
        const err: any = new Error("MySQL自动回滚失败");
        err.restoreCriticalFailure = true;
        throw err;
      };
      await assert.rejects(() => service.restoreBackup({ filename: "failed.zip" }), /MySQL自动回滚失败.*写入保护状态/);
      assert.equal(restoreMaintenance.isActive(), true);
      assert.match(restoreMaintenance.getCriticalReason() || "", /MySQL自动回滚失败/);
      assert.ok(fs.existsSync(markerPath));
      const marker = JSON.parse(await fs.promises.readFile(markerPath, "utf8"));
      assert.match(marker.reason, /MySQL自动回滚失败/);

      (service as any).restoreBackupInternal = async () => {
        throw new Error("重试再次失败");
      };
      await assert.rejects(() => service.restoreBackup({ filename: "retry.zip" }), /重试再次失败.*写入保护状态/);
      assert.equal(restoreMaintenance.isActive(), true);
      assert.match(restoreMaintenance.getCriticalReason() || "", /故障保护状态下重试恢复失败/);

      (service as any).restoreBackupInternal = async () => ({ ok: true });
      const result: any = await service.restoreBackup({ filename: "success.zip" });
      assert.equal(result.ok, true);
      assert.equal(restoreMaintenance.isActive(), false);
      assert.equal(restoreMaintenance.getCriticalReason(), null);
      assert.equal(fs.existsSync(markerPath), false);
    } finally {
      restoreMaintenance.clearCriticalFailure(markerPath);
      leaveRestoreMaintenance();
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("DbBackupSettingService 系统定时备份", () => {
  function createScheduleService() {
    const setting: any = {
      backupDir: "certd_backup",
      scheduleCron: "",
      scheduleFilePrefix: "Certd_db_backup",
      scheduleWithUpload: true,
      scheduleBackupKey: "",
      schedulePasswordEncrypted: "",
      schedulePgDumpPath: "",
      scheduleRetainDays: 0,
      scheduleMaxBackupCount: 0,
    };
    const savedSettings: any[] = [];
    const cronTasks = new Map<string, any>();
    const removeCalls: string[] = [];
    const service = new DbBackupSettingService();
    service.sysSettingsService = {
      async getSetting() {
        return setting;
      },
      async saveSetting(bean: any) {
        Object.assign(setting, bean);
        savedSettings.push(JSON.parse(JSON.stringify(bean)));
      },
    } as any;
    (service as any).cron = {
      remove(name: string) {
        removeCalls.push(name);
        cronTasks.delete(name);
      },
      register(req: any) {
        cronTasks.set(req.name, req);
      },
    };
    const encryptService = new EncryptService();
    encryptService.encryptor = new Encryptor(Buffer.alloc(32, 2).toString("base64"));
    service.encryptService = encryptService;
    return { service, setting, savedSettings, cronTasks, removeCalls };
  }

  it("保存定时任务时加密密码、注册Cron，并支持关闭与清空密码", async () => {
    const { service, setting, cronTasks, removeCalls } = createScheduleService();
    const saved = await service.saveBackupSchedule({
      cron: "0 0 3 * * *",
      filePrefix: "Certd_db_backup",
      withUpload: false,
      backupPassword: "schedule-secret",
      retainDays: 7,
      maxBackupCount: 3,
      pgDumpPath: "/usr/bin/pg_dump",
    });
    assert.equal(saved.cron, "0 0 3 * * *");
    assert.equal(saved.filePrefix, "Certd_db_backup");
    assert.equal(saved.withUpload, false);
    assert.equal(saved.hasBackupPassword, true);
    assert.equal(saved.retainDays, 7);
    assert.equal(saved.maxBackupCount, 3);
    assert.notEqual(setting.schedulePasswordEncrypted, "schedule-secret");
    assert.equal(setting.schedulePasswordEncrypted.includes("schedule-secret"), false);
    assert.equal(cronTasks.get("databaseBackup")?.cron, "0 0 3 * * *");
    assert.equal(typeof cronTasks.get("databaseBackup")?.job, "function");

    let runCount = 0;
    (service as any).runScheduledBackup = async () => {
      runCount++;
      return { filename: "scheduled.zip", encryption: "password" };
    };
    await cronTasks.get("databaseBackup").job();
    assert.equal(runCount, 1);

    const disabled = await service.saveBackupSchedule({
      cron: "",
      filePrefix: "Certd_db_backup",
      withUpload: true,
      clearBackupPassword: true,
    });
    assert.equal(disabled.cron, "");
    assert.equal(disabled.hasBackupPassword, false);
    assert.equal(setting.schedulePasswordEncrypted, "");
    assert.equal(cronTasks.has("databaseBackup"), false);
    assert.ok(removeCalls.includes("databaseBackup"));
  });

  it("校验定时任务Cron、加密配置和保留数量", async () => {
    const { service } = createScheduleService();
    await assert.rejects(
      () => service.saveBackupSchedule({ cron: "invalid cron", backupPassword: "password" }),
      /Cron表达式无效/
    );
    await assert.rejects(
      () => service.saveBackupSchedule({ cron: "0 0 3 * * *" }),
      /定时备份必须配置ZIP密码或RSA公钥加密/
    );
    await assert.rejects(
      () => service.saveBackupSchedule({ cron: "0 0 3 * * *", backupKey: "not-a-key" }),
      /RSA公钥|公钥/
    );
    await assert.rejects(
      () => service.saveBackupSchedule({ cron: "0 0 3 * * *", backupPassword: "password", maxBackupCount: -1 }),
      /最多保留备份数量必须是非负整数/
    );

    const keyPair = await generateBackupRsaKeyPair(2048);
    const saved = await service.saveBackupSchedule({
      cron: "* * 3 * * *",
      backupKey: keyPair.publicKey,
      filePrefix: "MyBackup",
      withUpload: true,
    });
    assert.equal(saved.cron, "0 0 3 * * *");
    assert.equal(saved.backupKey, keyPair.publicKey.trim());
  });

  it("读取和重载定时备份配置", async () => {
    const { service, setting, cronTasks } = createScheduleService();
    setting.scheduleCron = "0 30 4 * * *";
    setting.scheduleFilePrefix = "ReloadBackup";
    setting.schedulePasswordEncrypted = "encrypted";
    const info = await service.getBackupSchedule();
    assert.equal(info.cron, "0 30 4 * * *");
    assert.equal(info.filePrefix, "ReloadBackup");
    assert.equal(info.hasBackupPassword, true);
    await service.reloadBackupSchedule();
    assert.equal(cronTasks.get("databaseBackup")?.cron, "0 30 4 * * *");
  });
});
