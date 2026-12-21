import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Encryptor, EncryptService } from "@certd/lib-server";
import { DbBackupSettingService } from "./db-backup-setting-service.js";
import { DbBackupSigningService, createBackupArchive, createBackupSigningKey, runLocalDatabaseBackup, verifyBackupManifestSignature } from "./backup/index.js";

const logger = { info() {}, warn() {}, error() {} } as any;

function hasSqlite3Cli() {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    return true;
  } catch (e) {
    return false;
  }
}

function createServiceFixture(tempDir: string) {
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
  encryptService.encryptor = new Encryptor(Buffer.alloc(32, 3).toString("base64"));
  const signingService = new DbBackupSigningService();
  (signingService as any).sysSettingsService = sysSettingsService;
  (signingService as any).encryptService = encryptService;
  const dbConfig = { type: "sqlite" as const, database: "" };
  const cronTasks = new Map<string, any>();
  const removeCalls: string[] = [];
  const service = new DbBackupSettingService();
  (service as any).sysSettingsService = sysSettingsService;
  (service as any).signingService = signingService;
  (service as any).dbAdapter = {
    getBackupConfig() {
      return dbConfig;
    },
  };
  (service as any).cron = {
    remove(name: string) {
      removeCalls.push(name);
      cronTasks.delete(name);
    },
    register(req: any) {
      cronTasks.set(req.name, req);
    },
  };
  service.dataDir = path.join(tempDir, "data");
  service.staticFileConfig = { dirs: { default: { dir: path.join(tempDir, "public") } } };
  return { service, signingService, dbConfig, stored, cronTasks, removeCalls };
}

describe("DbBackupSettingService 系统备份管理", () => {
  it("校验备份目录，拒绝系统根目录、公开静态目录和上传目录", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-dir-"));
    try {
      const { service } = createServiceFixture(tempDir);
      await assert.rejects(() => service.validateBackupDir("/"), /不能为系统根目录/);
      await assert.rejects(() => service.validateBackupDir(path.join(tempDir, "public", "nested")), /公开静态目录或上传目录/);
      await assert.rejects(() => service.validateBackupDir(path.join(tempDir, "data", "upload", "nested")), /公开静态目录或上传目录/);

      const backupDir = path.join(tempDir, "backups");
      const saved = await service.saveBackupDir(backupDir);
      assert.equal(saved.dir, backupDir);
      assert.equal(saved.resolvedDir, backupDir);
      const current = await service.getBackupDir();
      assert.deepEqual(current, { dir: backupDir, resolvedDir: backupDir });
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("备份列表、预览与删除使用系统设置中的签名公钥校验，并拒绝路径穿越", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-manage-"));
    try {
      const { service, signingService } = createServiceFixture(tempDir);
      const backupDir = path.join(tempDir, "backups");
      await fs.promises.mkdir(backupDir, { recursive: true });
      await service.saveBackupDir(backupDir);

      const dumpPath = path.join(tempDir, "database.sqlite");
      await fs.promises.writeFile(dumpPath, "dummy");
      const filename = "Certd_db_backup_manual_20261221_120000_abcd1234_v1.48.0_SQLite.zip";
      const zipPath = path.join(backupDir, filename);
      const signingKey = await signingService.ensureSigningKey();
      const archive = await createBackupArchive({
        dumpPath,
        dumpFilename: "database.sqlite",
        dbType: "sqlite",
        outputZipPath: zipPath,
        withUpload: false,
        backupSource: "manual",
        signingKey,
        logger,
      });
      assert.equal(archive.manifest.signature?.key_id, signingKey.keyId);

      const listed = await service.listFiles();
      assert.equal(listed.files.length, 1);
      assert.equal(listed.files[0].name, filename);
      assert.equal(listed.files[0].source, "local");
      assert.equal(listed.files[0].backupSource, "manual");

      const preview = await service.previewBackup({ filename });
      assert.equal(preview.signature.status, "valid");
      assert.equal(preview.signatureSource, "local");
      assert.equal(preview.instanceCheck.status, "same");
      assert.equal(preview.databaseFile, "database.sqlite");
      assert.equal("encryption" in preview, false);
      assert.equal(verifyBackupManifestSignature(preview.manifest, [signingKey.publicKeyPem]).verified, true);

      await assert.rejects(() => service.previewBackup({ filename: "../outside.zip" }), /备份文件名不合法/);
      await assert.rejects(() => service.previewBackup({ filename: "missing.zip" }), /备份文件不存在/);
      const otherDir = path.join(tempDir, "other-backups");
      await fs.promises.mkdir(otherDir, { recursive: true });
      await assert.rejects(() => service.listFiles({ dir: otherDir }), /只能操作当前配置备份目录/);

      const deleted = await service.deleteBackupFile({ filename });
      assert.equal(deleted.filename, filename);
      assert.equal(fs.existsSync(zipPath), false);
      await assert.rejects(() => service.deleteBackupFile({ filename }), /备份文件不存在/);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("保存定时任务注册Cron，支持关闭与参数校验", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-schedule-"));
    try {
      const { service, stored, cronTasks, removeCalls } = createServiceFixture(tempDir);
      const saved = await service.saveBackupSchedule({
        cron: "* * 3 * * *",
        filePrefix: "MyBackup",
        withUpload: false,
        pgDumpPath: "/usr/bin/pg_dump",
        retainDays: 7,
        maxBackupCount: 3,
      });
      assert.equal(saved.cron, "0 0 3 * * *");
      assert.equal(saved.filePrefix, "MyBackup");
      assert.equal(saved.withUpload, false);
      assert.equal(saved.pgDumpPath, "/usr/bin/pg_dump");
      assert.equal(saved.retainDays, 7);
      assert.equal(saved.maxBackupCount, 3);
      assert.equal(cronTasks.get("databaseBackup")?.cron, "0 0 3 * * *");
      assert.equal(typeof cronTasks.get("databaseBackup")?.job, "function");
      assert.ok(stored.has("sys.db.backup"));

      let jobRunCount = 0;
      (service as any).runScheduledBackup = async () => {
        jobRunCount++;
        return { filename: "scheduled.zip" };
      };
      await cronTasks.get("databaseBackup").job();
      assert.equal(jobRunCount, 1);

      const disabled = await service.saveBackupSchedule({ cron: "", filePrefix: "Certd_db_backup", withUpload: true });
      assert.equal(disabled.cron, "");
      assert.equal(cronTasks.has("databaseBackup"), false);
      assert.ok(removeCalls.includes("databaseBackup"));

      await assert.rejects(() => service.saveBackupSchedule({ cron: "invalid cron" }), /Cron表达式无效/);
      await assert.rejects(() => service.saveBackupSchedule({ cron: "0 0 3 * * *", filePrefix: "../bad" }), /前缀格式无效/);
      await assert.rejects(() => service.saveBackupSchedule({ cron: "0 0 3 * * *", maxBackupCount: -1 }), /最多保留备份数量/);
      await assert.rejects(() => service.saveBackupSchedule({ cron: "0 0 3 * * *", retainDays: 1.5 }), /保留天数必须是非负整数/);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });


  const sqliteIt = hasSqlite3Cli() ? it : it.skip;

  sqliteIt("恢复数据库前自动生成prerestore备份，恢复成功后数据库与上传文件备份可预览", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-restore-"));
    try {
      const { service, signingService, dbConfig } = createServiceFixture(tempDir);
      const currentDb = path.join(tempDir, "current.sqlite");
      const targetDb = path.join(tempDir, "target.sqlite");
      execFileSync("sqlite3", [currentDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'before-restore');"]);
      execFileSync("sqlite3", [targetDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'target-backup');"]);
      dbConfig.database = currentDb;
      const backupDir = path.join(tempDir, "backups");
      await service.saveBackupDir(backupDir);
      await fs.promises.mkdir(path.join(tempDir, "data", "upload"), { recursive: true });
      await fs.promises.writeFile(path.join(tempDir, "data", "upload", "keep.txt"), "upload-content");

      const signingKey = await signingService.ensureSigningKey();
      const targetBackup = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: targetDb },
        backupDir,
        withUpload: false,
        signingKey,
        backupSource: "manual",
        logger,
      });

      const result = await service.restoreBackup({ filename: targetBackup.filename });
      assert.equal(result.manifest.database_type, "sqlite");
      assert.equal(result.signature.status, "valid");
      assert.equal(result.instanceCheck.status, "same");
      assert.ok(result.preRestoreBackup);
      assert.match(result.preRestoreBackup.filename, /^Certd_db_backup_prerestore_.*_SQLite\.zip$/);
      assert.equal(result.preRestoreBackup.recoverableAfterRestore, true);
      assert.equal(result.preRestoreBackup.warning, undefined);
      assert.equal(fs.existsSync(result.preRestoreBackup.path), true);
      const restoredValue = execFileSync("sqlite3", [currentDb, "SELECT val FROM sample WHERE id=1"]).toString().trim();
      assert.equal(restoredValue, "target-backup");

      const listed = await service.listFiles();
      const preItem = listed.files.find(file => file.name === result.preRestoreBackup!.filename);
      assert.ok(preItem);
      assert.equal(preItem.source, "local");
      assert.equal(preItem.backupSource, "prerestore");
      const preview = await service.previewBackup({ filename: result.preRestoreBackup!.filename });
      assert.equal(preview.manifest.backup_source, "prerestore");
      assert.equal(preview.signature.status, "valid");
      assert.equal(preview.signatureSource, "local");
      assert.ok(preview.manifest.files.some((file: any) => /^upload-\d{8}\/keep\.txt$/.test(file.name)));
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });


  sqliteIt("恢复包含上传文件的备份时默认解压到独立目录，不覆盖当前上传目录", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-upload-restore-"));
    try {
      const { service, signingService, dbConfig } = createServiceFixture(tempDir);
      const currentDb = path.join(tempDir, "current.sqlite");
      const targetDb = path.join(tempDir, "target.sqlite");
      execFileSync("sqlite3", [currentDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'original');"]);
      execFileSync("sqlite3", [targetDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'restored');"]);
      dbConfig.database = currentDb;
      const backupDir = path.join(tempDir, "backups");
      await service.saveBackupDir(backupDir);
      const currentUploadDir = path.join(tempDir, "data", "upload");
      await fs.promises.mkdir(currentUploadDir, { recursive: true });
      await fs.promises.writeFile(path.join(currentUploadDir, "keep.txt"), "keep");
      const targetUploadDir = path.join(tempDir, "target-upload");
      await fs.promises.mkdir(targetUploadDir, { recursive: true });
      await fs.promises.writeFile(path.join(targetUploadDir, "restored.txt"), "restored-upload");

      const signingKey = await signingService.ensureSigningKey();
      const targetBackup = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: targetDb },
        backupDir,
        uploadDir: targetUploadDir,
        withUpload: true,
        signingKey,
        backupSource: "manual",
        logger,
      });
      const result = await service.restoreBackup({ filename: targetBackup.filename, overwriteUploads: false });
      assert.ok(result.uploads);
      assert.equal(result.uploads.mode, "staging");
      assert.match(path.basename(result.uploads.dir), /^upload-\d{8}$/);
      assert.equal(await fs.promises.readFile(path.join(result.uploads.dir, "restored.txt"), "utf8"), "restored-upload");
      assert.equal(await fs.promises.readFile(path.join(currentUploadDir, "keep.txt"), "utf8"), "keep");
      assert.equal(fs.existsSync(path.join(currentUploadDir, "restored.txt")), false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("恢复失败时使用恢复前备份自动回滚数据库", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-rollback-"));
    try {
      const { service, signingService, dbConfig } = createServiceFixture(tempDir);
      const currentDb = path.join(tempDir, "current.sqlite");
      execFileSync("sqlite3", [currentDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'original-data');"]);
      dbConfig.database = currentDb;
      const backupDir = path.join(tempDir, "backups");
      await service.saveBackupDir(backupDir);
      await fs.promises.mkdir(backupDir, { recursive: true });

      const signingKey = await signingService.ensureSigningKey();
      const corruptDump = path.join(tempDir, "corrupt.sqlite");
      await fs.promises.writeFile(corruptDump, "not a sqlite database");
      const corruptFilename = "Certd_db_backup_manual_20261221_120000_abcd1234_v1.48.0_SQLite.zip";
      await createBackupArchive({
        dumpPath: corruptDump,
        dumpFilename: "database.sqlite",
        dbType: "sqlite",
        outputZipPath: path.join(backupDir, corruptFilename),
        withUpload: false,
        backupSource: "manual",
        signingKey,
        logger,
      });

      await assert.rejects(() => service.restoreBackup({ filename: corruptFilename }), /SQLite备份文件格式无效/);
      const currentValue = execFileSync("sqlite3", [currentDb, "SELECT val FROM sample WHERE id=1"]).toString().trim();
      assert.equal(currentValue, "original-data");
      const backupFiles = await fs.promises.readdir(backupDir);
      assert.ok(backupFiles.some(name => /_prerestore_/.test(name)), "恢复失败后应保留恢复前自动备份");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("签名无效的备份禁止恢复且不生成恢复前备份", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-signature-"));
    try {
      const { service, dbConfig } = createServiceFixture(tempDir);
      const currentDb = path.join(tempDir, "current.sqlite");
      execFileSync("sqlite3", [currentDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'safe');"]);
      dbConfig.database = currentDb;
      const backupDir = path.join(tempDir, "backups");
      await service.saveBackupDir(backupDir);
      await fs.promises.mkdir(backupDir, { recursive: true });

      const dumpPath = path.join(tempDir, "database.sqlite");
      execFileSync("sqlite3", [dumpPath, "CREATE TABLE t(id INTEGER);"]);
      const fakeSigningKey = createBackupSigningKey();
      const badFilename = "Certd_db_backup_manual_20261221_120000_abcd1234_v1.48.0_SQLite.zip";
      await createBackupArchive({
        dumpPath,
        dumpFilename: "database.sqlite",
        dbType: "sqlite",
        outputZipPath: path.join(backupDir, badFilename),
        withUpload: false,
        backupSource: "manual",
        signingKey: undefined as any,
        signManifest: async () => ({
          algorithm: "RSA-SHA256",
          signer: fakeSigningKey.signer,
          key_id: fakeSigningKey.keyId,
          instance_id: fakeSigningKey.instanceId,
          public_key_pem: fakeSigningKey.publicKeyPem,
          signed_at: new Date().toISOString(),
          value: Buffer.from("invalid-signature").toString("base64"),
        }),
        logger,
      });

      await assert.rejects(() => service.restoreBackup({ filename: badFilename }), /数字签名校验失败/);
      const backupFiles = await fs.promises.readdir(backupDir);
      assert.equal(backupFiles.some(name => /_prerestore_/.test(name)), false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("手动与定时备份生成签名ZIP，并按最大保留数量清理定时备份", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-run-"));
    try {
      const { service, dbConfig } = createServiceFixture(tempDir);
      const dbPath = path.join(tempDir, "source.sqlite");
      execFileSync("sqlite3", [dbPath, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'ok');"]);
      dbConfig.database = dbPath;
      const backupDir = path.join(tempDir, "backups");
      await service.saveBackupDir(backupDir);

      const manual = await service.runBackup({ filePrefix: "ManualBackup", withUpload: false });
      assert.match(manual.filename, /^ManualBackup_manual_.*_SQLite\.zip$/);
      assert.equal(fs.existsSync(manual.path), true);
      const manualPreview = await service.previewBackup({ filename: manual.filename });
      assert.equal(manualPreview.signature.status, "valid");
      assert.equal(manualPreview.signatureSource, "local");
      assert.equal(manualPreview.manifest.backup_source, "manual");

      await service.saveBackupSchedule({
        cron: "0 0 3 * * *",
        filePrefix: "ScheduledBackup",
        withUpload: false,
        retainDays: 0,
        maxBackupCount: 1,
      });
      const first = await service.runScheduledBackup();
      assert.match(first.filename, /^ScheduledBackup_pipeline_.*_SQLite\.zip$/);
      await fs.promises.utimes(first.path, new Date(Date.now() - 10000), new Date(Date.now() - 10000));
      const second = await service.runScheduledBackup();
      const scheduledFiles = (await fs.promises.readdir(backupDir)).filter(name => name.startsWith("ScheduledBackup_pipeline_"));
      assert.deepEqual(scheduledFiles, [second.filename]);
      assert.equal(fs.existsSync(first.path), false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});
