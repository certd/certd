import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { execFileSync } from "node:child_process";
import { Encryptor, EncryptService } from "@certd/lib-server";
import { DbBackupSettingService } from "./db-backup-setting-service.js";
import { DbBackupSigningService, createBackupArchive, createBackupEnvelope, createBackupSigningKey, encryptBackupFile, runLocalDatabaseBackup, verifyBackupManifestSignature } from "./backup/index.js";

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
  encryptService.doInit = async () => {};
  const signingService = new DbBackupSigningService();
  (signingService as any).sysSettingsService = sysSettingsService;
  (signingService as any).encryptService = encryptService;
  const dbConfig = { type: "sqlite" as const, database: "" };
  const cronTasks = new Map<string, any>();
  const removeCalls: string[] = [];
  const service = new DbBackupSettingService();
  (service as any).sysSettingsService = sysSettingsService;
  (service as any).encryptService = encryptService;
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
  return { service, signingService, encryptService, dbConfig, stored, cronTasks, removeCalls };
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

  (process.platform === "win32" ? it.skip : it)("拒绝指向系统根目录的符号链接作为备份目录", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-root-link-"));
    try {
      const { service } = createServiceFixture(tempDir);
      const rootLink = path.join(tempDir, "root-link");
      await fs.promises.symlink(path.parse(tempDir).root, rootLink);
      await assert.rejects(() => service.validateBackupDir(rootLink), /不能为系统根目录/);
      await assert.rejects(() => service.saveBackupDir(rootLink), /不能为系统根目录/);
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
      assert.equal(preview.needCredential, false);
      assert.equal(preview.encryption, "plain");
      assert.equal(verifyBackupManifestSignature(preview.manifest, [signingKey.publicKeyPem]).verified, true);

      const downloadFile = await service.getBackupFileForDownload({ filename });
      assert.equal(downloadFile.filePath, zipPath);
      await fs.promises.writeFile(path.join(backupDir, "not-a-backup.txt"), "not a backup");
      await assert.rejects(() => service.getBackupFileForDownload({ filename: "not-a-backup.txt" }), /不是可下载的备份文件/);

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

  (hasSqlite3Cli() ? it : it.skip)("Envelope备份无需解密验证外层签名，伪造Envelope拒绝回退旧格式", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-envelope-"));
    try {
      const { service, dbConfig } = createServiceFixture(tempDir);
      const dbPath = path.join(tempDir, "source.sqlite");
      execFileSync("sqlite3", [dbPath, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'ok');"]);
      dbConfig.database = dbPath;
      const backupDir = path.join(tempDir, "backups");
      await service.saveBackupDir(backupDir);

      const backup = await service.runBackup({ filePrefix: "EnvPlain", withUpload: false });
      assert.match(backup.filename, /^EnvPlain_manual_.*\.zip\.cdbk$/);
      const preview = await service.previewBackup({ filename: backup.filename });
      assert.equal(preview.needCredential, false);
      assert.equal(preview.format, "envelope");
      assert.equal(preview.envelope?.signatureVerified, true);
      assert.equal(preview.envelope?.payloadVerified, true);
      assert.equal(preview.envelope?.innerManifestVerified, true);
      assert.equal(preview.envelope?.signerTrust, "local");
      assert.equal(preview.signature.status, "valid");
      assert.equal(preview.signatureSource, "local");

      const tamperedName = backup.filename.replace(".zip.cdbk", "-tampered.zip.cdbk");
      const tamperedPath = path.join(backupDir, tamperedName);
      const tampered = await fs.promises.readFile(backup.path);
      tampered[20] ^= 0xff;
      await fs.promises.writeFile(tamperedPath, tampered);
      await assert.rejects(() => service.previewBackup({ filename: tamperedName }), /外层签名校验失败/);
      await assert.rejects(() => service.restoreBackup({ filename: tamperedName }), /外层签名校验失败/);

      const wrongExtPath = path.join(tempDir, "wrong-ext.enc.cdbk");
      await fs.promises.copyFile(backup.path, wrongExtPath);
      await assert.rejects(() => service.importBackupFile({ filename: "wrong-ext.enc.cdbk", source: fs.createReadStream(wrongExtPath) }), /扩展名与加密格式不匹配/);
      const imported = await service.importBackupFile({ filename: "imported-envelope.zip.cdbk", source: fs.createReadStream(backup.path) });
      assert.equal(imported.filename, "imported-envelope.zip.cdbk");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("旧ZIP格式继续使用旧验证并标记为legacy", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-legacy-"));
    try {
      const { service, signingService } = createServiceFixture(tempDir);
      const backupDir = path.join(tempDir, "backups");
      await fs.promises.mkdir(backupDir, { recursive: true });
      await service.saveBackupDir(backupDir);
      const dumpPath = path.join(tempDir, "database.sqlite");
      await fs.promises.writeFile(dumpPath, "dummy");
      const filename = "LegacyBackup_manual_20261221_120000_abcd1234_v1.48.0_SQLite.zip";
      const zipPath = path.join(backupDir, filename);
      const signingKey = await signingService.ensureSigningKey();
      await createBackupArchive({
        dumpPath,
        dumpFilename: "database.sqlite",
        dbType: "sqlite",
        outputZipPath: zipPath,
        withUpload: false,
        backupSource: "manual",
        signingKey,
        logger,
      });
      const preview = await service.previewBackup({ filename });
      assert.equal(preview.needCredential, false);
      assert.equal(preview.format, "legacy");
      assert.equal(preview.envelope, undefined);
      assert.equal(preview.signature.status, "valid");
      assert.equal(preview.signatureSource, "local");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("导入有效备份文件到配置目录并拒绝覆盖或无效文件", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-import-"));
    try {
      const { service, signingService } = createServiceFixture(tempDir);
      const backupDir = path.join(tempDir, "backups");
      await service.saveBackupDir(backupDir);

      const dumpPath = path.join(tempDir, "database.sqlite");
      const sourcePath = path.join(tempDir, "source-backup.zip");
      const filename = "imported-backup.zip";
      await fs.promises.writeFile(dumpPath, "sqlite-dump-content");
      const signingKey = await signingService.ensureSigningKey();
      await createBackupArchive({
        dumpPath,
        dumpFilename: "database.sqlite",
        dbType: "sqlite",
        outputZipPath: sourcePath,
        withUpload: false,
        backupSource: "manual",
        signingKey,
        logger,
      });

      const imported = await service.importBackupFile({ filename, source: fs.createReadStream(sourcePath) });
      assert.equal(imported.filename, filename);
      assert.equal(imported.dir, backupDir);
      assert.deepEqual(await fs.promises.readFile(path.join(backupDir, filename)), await fs.promises.readFile(sourcePath));
      const listed = await service.listFiles();
      assert.equal(listed.files.length, 1);
      assert.equal(listed.files[0].name, filename);
      assert.equal((await service.previewBackup({ filename })).signature.status, "valid");

      const keyPair = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const encryptedPath = path.join(tempDir, "encrypted-backup.zip.enc");
      await encryptBackupFile({ inputPath: sourcePath, outputPath: encryptedPath, publicKey: keyPair.publicKey });
      const encrypted = await service.importBackupFile({ filename: "encrypted-backup.zip.enc", source: fs.createReadStream(encryptedPath) });
      assert.equal(encrypted.filename, "encrypted-backup.zip.enc");
      assert.equal((await service.listFiles()).files.length, 2);

      await assert.rejects(() => service.importBackupFile({ filename, source: fs.createReadStream(sourcePath) }), /已存在/);
      await assert.rejects(() => service.importBackupFile({ filename: "invalid.zip", source: Readable.from(Buffer.from("not a backup")) }), /不是有效的备份文件/);
      await assert.rejects(() => service.importBackupFile({ filename: "../escape.zip", source: Readable.from(Buffer.from("not a backup")) }), /文件名不合法/);
      await assert.rejects(() => service.importBackupFile({ filename: "C:escape.zip", source: Readable.from(Buffer.from("not a backup")) }), /文件名不合法/);
      assert.deepEqual((await fs.promises.readdir(backupDir)).sort(), [filename, "encrypted-backup.zip.enc"].sort());
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("异步启动手动备份并更新任务状态，启动后保留请求参数快照", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-task-"));
    try {
      const { service } = createServiceFixture(tempDir);
      const backupDir = path.join(tempDir, "backups");
      await service.saveBackupDir(backupDir);
      let capturedRequest: any;
      let finishBackup: ((result: any) => void) | undefined;
      (service as any).runBackup = (req: any) => {
        capturedRequest = req;
        return new Promise(resolve => {
          finishBackup = resolve;
        });
      };

      const request = { backupPassword: "one-time-password" };
      const started = await service.startBackup(request);
      request.backupPassword = "";
      assert.equal(started.status, "running");
      assert.equal(capturedRequest.backupPassword, "one-time-password");
      const listed = await service.listFiles();
      assert.equal(
        listed.files.some(file => file.taskId === started.taskId && file.status === "running"),
        true
      );

      await fs.promises.mkdir(backupDir, { recursive: true });
      await fs.promises.writeFile(path.join(backupDir, "manual-result.zip"), "backup-content");
      finishBackup?.({ filename: "manual-result.zip", size: 123, encryption: "none" });
      await new Promise(resolve => setTimeout(resolve, 0));
      const completedFiles = await service.listFiles();
      const completed = completedFiles.files.find(file => file.taskId === started.taskId);
      assert.equal(completed?.status, "completed");
      assert.equal(completed?.name, "manual-result.zip");

      service.runBackup = async () => {
        throw new Error("backup failed");
      };
      const failing = await service.startBackup();
      assert.equal(failing.status, "running");
      const failedFiles = await service.listFiles();
      assert.equal(failedFiles.files.find(file => file.taskId === failing.taskId)?.status, "failed");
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

  it("按选择保存备份加密方式并校验凭据", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-encryption-"));
    try {
      const { service, stored } = createServiceFixture(tempDir);
      assert.equal((await service.getBackupSchedule()).encryption, "none");
      await assert.rejects(() => service.saveBackupSchedule({ encryption: "unsupported" as "none" }), /加密方式无效/);
      await assert.rejects(() => service.saveBackupSchedule({ encryption: "password" }), /请输入.*密码/);
      await assert.rejects(() => service.saveBackupSchedule({ encryption: "key" }), /请输入.*公钥/);

      const password = await service.saveBackupSchedule({ encryption: "password", backupPassword: "test-password" });
      assert.equal(password.encryption, "password");
      assert.equal(password.hasBackupPassword, true);
      assert.equal((await service.saveBackupSchedule({ encryption: "password" })).hasBackupPassword, true);

      const { publicKey } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const key = await service.saveBackupSchedule({ encryption: "key", backupKey: publicKey, backupPassword: "ignored" });
      assert.equal(key.encryption, "key");
      assert.equal(key.backupKey.trim(), publicKey.trim());
      assert.equal(key.hasBackupPassword, false);

      const disabled = await service.saveBackupSchedule({ encryption: "none", backupKey: publicKey, backupPassword: "ignored" });
      assert.equal(disabled.encryption, "none");
      const setting = JSON.parse(stored.get("sys.db.backup") || "{}");
      assert.equal(setting.backupKey, "");
      assert.equal(setting.backupPasswordEncrypted, "");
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
      assert.match(result.preRestoreBackup.filename, /^Certd_db_backup_prerestore_.*_SQLite\.zip\.cdbk$/);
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
      assert.deepEqual(
        preview.manifest.files.map((file: any) => file.name),
        ["current.sqlite"]
      );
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
      assert.ok(
        backupFiles.some(name => /_prerestore_/.test(name)),
        "恢复失败后应保留恢复前自动备份"
      );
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
      assert.equal(
        backupFiles.some(name => /_prerestore_/.test(name)),
        false
      );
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
      assert.match(manual.filename, /^ManualBackup_manual_.*_SQLite\.zip\.cdbk$/);
      assert.equal(fs.existsSync(manual.path), true);
      const manualPreview = await service.previewBackup({ filename: manual.filename });
      assert.equal(manualPreview.signature.status, "valid");
      assert.equal(manualPreview.signatureSource, "local");
      assert.equal(manualPreview.manifest.backup_source, "manual");
      assert.equal(manualPreview.databaseFile, "source.sqlite");

      await service.saveBackupSchedule({
        cron: "0 0 3 * * *",
        filePrefix: "ScheduledBackup",
        withUpload: false,
        retainDays: 0,
        maxBackupCount: 1,
      });
      const first = await service.runScheduledBackup();
      assert.match(first.filename, /^ScheduledBackup_timer_.*_SQLite\.zip\.cdbk$/);
      await fs.promises.utimes(first.path, new Date(Date.now() - 10000), new Date(Date.now() - 10000));
      const second = await service.runScheduledBackup();
      const scheduledFiles = (await fs.promises.readdir(backupDir)).filter(name => name.startsWith("ScheduledBackup_timer_"));
      assert.deepEqual(scheduledFiles, [second.filename]);
      assert.equal(fs.existsSync(first.path), false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("手动备份使用统一备份设置中的目录和选项", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-shared-"));
    try {
      const { service, dbConfig } = createServiceFixture(tempDir);
      const dbPath = path.join(tempDir, "source.sqlite");
      execFileSync("sqlite3", [dbPath, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'ok');"]);
      dbConfig.database = dbPath;
      const backupDir = path.join(tempDir, "shared-backups");
      await service.saveBackupSchedule({
        backupDir,
        cron: "",
        filePrefix: "SharedBackup",
        withUpload: false,
      });

      const backup = await service.runBackup({});
      assert.equal(path.dirname(backup.path), backupDir);
      assert.match(backup.filename, /^SharedBackup_manual_.*_SQLite\.zip\.cdbk$/);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("定时备份密码加密保存、支持清除与公钥配置", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-enc-schedule-"));
    try {
      const { service, stored } = createServiceFixture(tempDir);
      const keyPair = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const backupDir = path.join(tempDir, "configured-backups");
      const saved = await service.saveBackupSchedule({
        backupDir,
        cron: "0 0 3 * * *",
        filePrefix: "EncSchedule",
        withUpload: false,
        backupPassword: "cron-pass",
        backupKey: keyPair.publicKey,
      });
      assert.equal(saved.backupDir, backupDir);
      assert.equal(saved.resolvedDir, backupDir);
      assert.equal(saved.hasBackupPassword, true);
      assert.equal(saved.backupKey.trim(), keyPair.publicKey.trim());
      const storedSetting = JSON.parse(stored.get("sys.db.backup") || "{}");
      assert.ok(storedSetting.backupPasswordEncrypted);
      assert.equal(storedSetting.backupPasswordEncrypted.includes("cron-pass"), false);
      const schedule = await service.getBackupSchedule();
      assert.equal(schedule.hasBackupPassword, true);
      assert.equal(JSON.stringify(schedule).includes("cron-pass"), false);

      const keepKey = await service.saveBackupSchedule({ cron: "0 0 3 * * *", filePrefix: "EncSchedule" });
      assert.equal(keepKey.hasBackupPassword, true);
      assert.equal(keepKey.backupKey.trim(), keyPair.publicKey.trim());
      const keepPassword = await service.saveBackupSchedule({ cron: "0 0 3 * * *", filePrefix: "EncSchedule", backupKey: "" });
      assert.equal(keepPassword.hasBackupPassword, true);
      assert.equal(keepPassword.backupKey, "");

      const cleared = await service.saveBackupSchedule({ cron: "", filePrefix: "EncSchedule", clearBackupPassword: true });
      assert.equal(cleared.hasBackupPassword, false);
      const clearedSetting = JSON.parse(stored.get("sys.db.backup") || "{}");
      assert.equal(clearedSetting.backupPasswordEncrypted, "");
      await assert.rejects(() => service.saveBackupSchedule({ cron: "0 0 3 * * *", backupKey: "invalid" }), /公钥|格式无效/);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("ZIP密码加密手动备份、预览和恢复均需正确密码", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-enc-password-"));
    try {
      const { service, dbConfig } = createServiceFixture(tempDir);
      const currentDb = path.join(tempDir, "current.sqlite");
      const targetDb = path.join(tempDir, "target.sqlite");
      execFileSync("sqlite3", [currentDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'current-original');"]);
      execFileSync("sqlite3", [targetDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'target-secret');"]);
      const backupDir = path.join(tempDir, "backups");
      await service.saveBackupDir(backupDir);

      dbConfig.database = targetDb;
      const backup = await service.runBackup({ filePrefix: "PwdBackup", withUpload: false, backupPassword: "secret-pass" });
      assert.equal(backup.encryption, "password");
      assert.match(backup.filename, /^PwdBackup_manual_.*-encrypt\.zip\.cdbk$/);
      assert.equal(fs.existsSync(backup.path), true);

      const listed = await service.listFiles();
      const listedItem = listed.files.find(file => file.name === backup.filename);
      assert.ok(listedItem);
      assert.equal(listedItem.encryption, "password");
      assert.equal(listedItem.source, "encrypted");

      dbConfig.database = currentDb;
      const needCredential = await service.previewBackup({ filename: backup.filename });
      assert.equal(needCredential.needCredential, true);
      assert.equal(needCredential.encryption, "password");
      await assert.rejects(() => service.previewBackup({ filename: backup.filename, password: "wrong" }), /密码错误|认证/);
      const preview = await service.previewBackup({ filename: backup.filename, password: "secret-pass" });
      assert.equal(preview.needCredential, false);
      assert.equal(preview.encryption, "password");
      assert.equal(preview.signature.status, "valid");
      assert.equal(preview.signatureSource, "local");

      await assert.rejects(() => service.restoreBackup({ filename: backup.filename }), /请提供ZIP密码/);
      const restored = await service.restoreBackup({ filename: backup.filename, password: "secret-pass" });
      assert.equal(restored.encryption, "password");
      assert.equal(restored.signature.status, "valid");
      assert.equal(restored.preRestoreBackup.recoverableAfterRestore, true);
      assert.equal(execFileSync("sqlite3", [currentDb, "SELECT val FROM sample WHERE id=1"]).toString().trim(), "target-secret");
      const prePreview = await service.previewBackup({ filename: restored.preRestoreBackup.filename });
      assert.equal(prePreview.needCredential, false);
      assert.equal(prePreview.encryption, "plain");

      await service.deleteBackupFile({ filename: backup.filename });
      assert.equal(fs.existsSync(backup.path), false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("RSA公钥加密手动备份可通过对应私钥预览和恢复", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-enc-key-"));
    try {
      const { service, dbConfig } = createServiceFixture(tempDir);
      const currentDb = path.join(tempDir, "current.sqlite");
      const targetDb = path.join(tempDir, "target.sqlite");
      execFileSync("sqlite3", [currentDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'current-original');"]);
      execFileSync("sqlite3", [targetDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'target-key');"]);
      const backupDir = path.join(tempDir, "backups");
      await service.saveBackupDir(backupDir);
      const keyPair = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const otherKeyPair = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });

      dbConfig.database = targetDb;
      const backup = await service.runBackup({ filePrefix: "KeyBackup", withUpload: false, backupKey: keyPair.publicKey });
      assert.equal(backup.encryption, "key");
      assert.match(backup.filename, /^KeyBackup_manual_.*-encrypt\.enc\.cdbk$/);
      const listed = await service.listFiles();
      const listedItem = listed.files.find(file => file.name === backup.filename);
      assert.ok(listedItem);
      assert.equal(listedItem.encryption, "key");
      assert.equal(listedItem.source, "encrypted");
      dbConfig.database = currentDb;

      const needCredential = await service.previewBackup({ filename: backup.filename });
      assert.equal(needCredential.needCredential, true);
      assert.equal(needCredential.encryption, "key");
      await assert.rejects(() => service.previewBackup({ filename: backup.filename, privateKey: otherKeyPair.privateKey }), /解密失败/);
      const preview = await service.previewBackup({ filename: backup.filename, privateKey: keyPair.privateKey });
      assert.equal(preview.needCredential, false);
      assert.equal(preview.encryption, "key");
      assert.equal(preview.signature.status, "valid");

      await assert.rejects(() => service.restoreBackup({ filename: backup.filename }), /请提供对应私钥/);
      const restored = await service.restoreBackup({ filename: backup.filename, privateKey: keyPair.privateKey });
      assert.equal(restored.encryption, "key");
      assert.equal(execFileSync("sqlite3", [currentDb, "SELECT val FROM sample WHERE id=1"]).toString().trim(), "target-key");
      await service.deleteBackupFile({ filename: backup.filename });
      assert.equal(fs.existsSync(backup.path), false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("定时备份使用已保存的ZIP密码加密生成备份并清理加密旧文件", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-enc-scheduled-run-"));
    try {
      const { service, dbConfig } = createServiceFixture(tempDir);
      const dbPath = path.join(tempDir, "source.sqlite");
      execFileSync("sqlite3", [dbPath, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'scheduled-encrypted');"]);
      dbConfig.database = dbPath;
      const backupDir = path.join(tempDir, "backups");
      await service.saveBackupDir(backupDir);
      await service.saveBackupSchedule({
        cron: "0 0 3 * * *",
        filePrefix: "CronEnc",
        withUpload: false,
        backupPassword: "cron-secret",
        retainDays: 0,
        maxBackupCount: 1,
      });
      const first = await service.runScheduledBackup();
      assert.equal(first.encryption, "password");
      assert.match(first.filename, /^CronEnc_timer_.*-encrypt\.zip\.cdbk$/);
      const needCredential = await service.previewBackup({ filename: first.filename });
      assert.equal(needCredential.needCredential, true);
      assert.equal(needCredential.encryption, "password");
      const preview = await service.previewBackup({ filename: first.filename, password: "cron-secret" });
      assert.equal(preview.signature.status, "valid");
      assert.equal(preview.encryption, "password");

      await fs.promises.utimes(first.path, new Date(Date.now() - 10000), new Date(Date.now() - 10000));
      const second = await service.runScheduledBackup();
      const scheduledFiles = (await fs.promises.readdir(backupDir)).filter(name => name.startsWith("CronEnc_timer_"));
      assert.deepEqual(scheduledFiles, [second.filename]);
      assert.equal(fs.existsSync(first.path), false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("系统加密密钥变化后定时备份密码解密失败，提示重新设置后可恢复", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-enc-schedule-key-changed-"));
    try {
      const { service, encryptService, dbConfig, stored } = createServiceFixture(tempDir);
      const dbPath = path.join(tempDir, "source.sqlite");
      execFileSync("sqlite3", [dbPath, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'key-mismatch');"]);
      dbConfig.database = dbPath;
      const backupDir = path.join(tempDir, "backups");
      await service.saveBackupDir(backupDir);
      await fs.promises.mkdir(backupDir, { recursive: true });
      await service.saveBackupSchedule({
        cron: "0 0 3 * * *",
        filePrefix: "KeyMismatch",
        withUpload: false,
        backupPassword: "old-secret",
      });
      const initialSchedule = await service.getBackupSchedule();
      assert.equal(initialSchedule.hasBackupPassword, true);
      assert.equal(initialSchedule.backupPasswordInvalid, false);
      const storedCipher = JSON.parse(stored.get("sys.db.backup") || "{}").backupPasswordEncrypted;
      assert.ok(storedCipher);

      encryptService.encryptor = new Encryptor(Buffer.alloc(32, 9).toString("base64"));
      const invalidSchedule = await service.getBackupSchedule();
      assert.equal(invalidSchedule.hasBackupPassword, true);
      assert.equal(invalidSchedule.backupPasswordInvalid, true);
      await assert.rejects(
        () => service.runScheduledBackup(),
        (error: any) => error?.message?.includes("备份密码无法解密") && !error.message.includes(storedCipher)
      );
      assert.deepEqual(await fs.promises.readdir(backupDir), []);

      await service.saveBackupSchedule({
        cron: "0 0 3 * * *",
        filePrefix: "KeyMismatch",
        withUpload: false,
        backupPassword: "new-secret",
      });
      const recoveredSchedule = await service.getBackupSchedule();
      assert.equal(recoveredSchedule.backupPasswordInvalid, false);
      const result = await service.runScheduledBackup();
      assert.equal(result.encryption, "password");
      const preview = await service.previewBackup({ filename: result.filename, password: "new-secret" });
      assert.equal(preview.signature.status, "valid");
      await assert.rejects(() => service.previewBackup({ filename: result.filename, password: "old-secret" }), /密码错误|认证/);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("同时配置RSA公钥和ZIP密码时，旧密码无法解密不阻断定时备份", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-enc-schedule-key-priority-"));
    try {
      const { service, encryptService, dbConfig } = createServiceFixture(tempDir);
      const dbPath = path.join(tempDir, "source.sqlite");
      execFileSync("sqlite3", [dbPath, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'rsa-priority');"]);
      dbConfig.database = dbPath;
      const backupDir = path.join(tempDir, "backups");
      await service.saveBackupDir(backupDir);
      const keyPair = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      await service.saveBackupSchedule({
        cron: "0 0 3 * * *",
        filePrefix: "RsaPriority",
        withUpload: false,
        backupKey: keyPair.publicKey,
        backupPassword: "old-secret",
      });

      // 模拟系统加密密钥变化导致旧ZIP密码无法解密
      encryptService.encryptor = new Encryptor(Buffer.alloc(32, 11).toString("base64"));
      const schedule = await service.getBackupSchedule();
      assert.equal(schedule.backupKey.trim(), keyPair.publicKey.trim());
      assert.equal(schedule.hasBackupPassword, true);
      assert.equal(schedule.backupPasswordInvalid, false);

      const result = await service.runScheduledBackup();
      assert.equal(result.encryption, "key");
      assert.match(result.filename, /^RsaPriority_timer_.*-encrypt\.enc\.cdbk$/);
      const preview = await service.previewBackup({ filename: result.filename, privateKey: keyPair.privateKey });
      assert.equal(preview.signature.status, "valid");
      assert.equal(preview.encryption, "key");
      const restored = await service.restoreBackup({ filename: result.filename, privateKey: keyPair.privateKey });
      assert.equal(restored.encryption, "key");
      assert.equal(execFileSync("sqlite3", [dbPath, "SELECT val FROM sample WHERE id=1"]).toString().trim(), "rsa-priority");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("加密备份解密后数据库恢复失败时清理临时文件并回滚", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-enc-restore-fail-"));
    try {
      const { service, signingService, dbConfig } = createServiceFixture(tempDir);
      const currentDb = path.join(tempDir, "current.sqlite");
      execFileSync("sqlite3", [currentDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'original-before-encrypted-restore');"]);
      dbConfig.database = currentDb;
      const backupDir = path.join(tempDir, "backups");
      await fs.promises.mkdir(backupDir, { recursive: true });
      await service.saveBackupDir(backupDir);
      const signingKey = await signingService.ensureSigningKey();
      const corruptDump = path.join(tempDir, "corrupt.sqlite");
      await fs.promises.writeFile(corruptDump, "not a sqlite database");
      const encryptedFilename = "Certd_db_backup_manual_20261221_120000_abcd1234_v1.48.0_SQLite-encrypt.zip";
      await createBackupArchive({
        dumpPath: corruptDump,
        dumpFilename: "database.sqlite",
        dbType: "sqlite",
        outputZipPath: path.join(backupDir, encryptedFilename),
        withUpload: false,
        backupSource: "manual",
        zipPassword: "restore-secret",
        signingKey,
        logger,
      });
      const beforeTmp = new Set((await fs.promises.readdir(os.tmpdir())).filter(name => name.startsWith("certd_db_restore_") || name.startsWith("certd_backup_decrypt_")));
      await assert.rejects(() => service.restoreBackup({ filename: encryptedFilename, password: "restore-secret" }), /SQLite备份文件格式无效/);
      assert.equal(execFileSync("sqlite3", [currentDb, "SELECT val FROM sample WHERE id=1"]).toString().trim(), "original-before-encrypted-restore");
      const backupFiles = await fs.promises.readdir(backupDir);
      assert.ok(backupFiles.some(name => /_prerestore_/.test(name)));
      const afterTmp = (await fs.promises.readdir(os.tmpdir())).filter(name => (name.startsWith("certd_db_restore_") || name.startsWith("certd_backup_decrypt_")) && !beforeTmp.has(name));
      assert.deepEqual(afterTmp, []);
      assert.equal(fs.existsSync(path.join(tempDir, "data", ".db-restore-journal.json")), false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("上传目录交换失败时回滚数据库与上传目录并清理恢复临时目录", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-upload-swap-fail-"));
    const originalRename = fs.promises.rename;
    try {
      const { service, signingService, dbConfig } = createServiceFixture(tempDir);
      const currentDb = path.join(tempDir, "current.sqlite");
      const targetDb = path.join(tempDir, "target.sqlite");
      execFileSync("sqlite3", [currentDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'current-original');"]);
      execFileSync("sqlite3", [targetDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'target-should-rollback');"]);
      dbConfig.database = currentDb;
      const backupDir = path.join(tempDir, "backups");
      await fs.promises.mkdir(backupDir, { recursive: true });
      await service.saveBackupDir(backupDir);
      const currentUploadDir = path.join(tempDir, "data", "upload");
      await fs.promises.mkdir(currentUploadDir, { recursive: true });
      await fs.promises.writeFile(path.join(currentUploadDir, "keep.txt"), "original-upload");
      const targetUploadDir = path.join(tempDir, "target-upload");
      await fs.promises.mkdir(targetUploadDir, { recursive: true });
      await fs.promises.writeFile(path.join(targetUploadDir, "restored.txt"), "target-upload");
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
      let failedOnce = false;
      (fs.promises as any).rename = async (oldPath: any, newPath: any) => {
        if (!failedOnce && path.resolve(newPath) === path.resolve(currentUploadDir) && String(oldPath).includes(".upload-restore-")) {
          failedOnce = true;
          throw new Error("模拟上传目录交换失败");
        }
        return await originalRename(oldPath, newPath);
      };
      await assert.rejects(() => service.restoreBackup({ filename: targetBackup.filename, overwriteUploads: true }), /模拟上传目录交换失败/);
      assert.equal(failedOnce, true);
      assert.equal(execFileSync("sqlite3", [currentDb, "SELECT val FROM sample WHERE id=1"]).toString().trim(), "current-original");
      assert.equal(await fs.promises.readFile(path.join(currentUploadDir, "keep.txt"), "utf8"), "original-upload");
      assert.equal(fs.existsSync(path.join(currentUploadDir, "restored.txt")), false);
      const dataDir = path.join(tempDir, "data");
      const entries = await fs.promises.readdir(dataDir);
      assert.equal(
        entries.some(name => name.startsWith(".upload-restore-")),
        false
      );
      assert.equal(fs.existsSync(path.join(dataDir, ".db-restore-journal.json")), false);
    } finally {
      (fs.promises as any).rename = originalRename;
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("未知来源Envelope备份支持一次性确认恢复且不持久化信任公钥", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-unknown-envelope-"));
    try {
      const { service, signingService, dbConfig, stored } = createServiceFixture(tempDir);
      const currentDb = path.join(tempDir, "current.sqlite");
      const targetDb = path.join(tempDir, "target.sqlite");
      execFileSync("sqlite3", [currentDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'original-local');"]);
      execFileSync("sqlite3", [targetDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'unknown-source');"]);
      dbConfig.database = currentDb;
      const backupDir = path.join(tempDir, "backups");
      await service.saveBackupDir(backupDir);
      const localKey = await signingService.ensureSigningKey();
      const externalKey = createBackupSigningKey();
      const targetBackup = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: targetDb },
        backupDir,
        withUpload: false,
        signingKey: externalKey,
        backupSource: "manual",
        logger,
      });

      const preview = await service.previewBackup({ filename: targetBackup.filename });
      assert.equal(preview.format, "envelope");
      assert.equal(preview.envelope?.signerTrust, "unknown");
      assert.equal(preview.signature?.status, "untrusted");
      assert.equal(preview.signature?.signatureValid, true);
      assert.equal(preview.instanceCheck?.requiresConfirmation, true);

      await assert.rejects(() => service.restoreBackup({ filename: targetBackup.filename }), /外层签名公钥不受信任/);
      assert.equal(
        (await fs.promises.readdir(backupDir)).some(name => /_prerestore_/.test(name)),
        false
      );

      const result = await service.restoreBackup({ filename: targetBackup.filename, acceptUnknownSignerRisk: true });
      assert.equal(result.format, "envelope");
      assert.equal(result.envelopeVerification?.valid, true);
      assert.equal(result.signature.status, "untrusted");
      assert.equal(execFileSync("sqlite3", [currentDb, "SELECT val FROM sample WHERE id=1"]).toString().trim(), "unknown-source");
      const signingSetting = JSON.parse(stored.get("sys.db.backup.signingKeys") || "{}");
      assert.deepEqual(signingSetting.trusted, []);
      assert.equal(JSON.stringify(signingSetting).includes(externalKey.publicKeyPem), false);
      assert.equal(signingSetting.local.keyId, localKey.keyId);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("旧格式未知来源备份同样支持一次性确认恢复", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-unknown-legacy-"));
    try {
      const { service, signingService, dbConfig, stored } = createServiceFixture(tempDir);
      const currentDb = path.join(tempDir, "current.sqlite");
      const targetDb = path.join(tempDir, "target.sqlite");
      execFileSync("sqlite3", [currentDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'original-local');"]);
      execFileSync("sqlite3", [targetDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'legacy-unknown');"]);
      dbConfig.database = currentDb;
      const backupDir = path.join(tempDir, "backups");
      await fs.promises.mkdir(backupDir, { recursive: true });
      await service.saveBackupDir(backupDir);
      await signingService.ensureSigningKey();
      const externalKey = createBackupSigningKey();
      const legacyFilename = "LegacyUnknown_manual_20261231_120000_abcd1234_v1.48.0_SQLite.zip";
      await createBackupArchive({
        dumpPath: targetDb,
        dumpFilename: "target.sqlite",
        dbType: "sqlite",
        outputZipPath: path.join(backupDir, legacyFilename),
        withUpload: false,
        backupSource: "manual",
        signingKey: externalKey,
        logger,
      });

      const preview = await service.previewBackup({ filename: legacyFilename });
      assert.equal(preview.format, "legacy");
      assert.equal(preview.signature?.status, "untrusted");
      assert.equal(preview.signature?.signatureValid, true);
      await assert.rejects(() => service.restoreBackup({ filename: legacyFilename }), /签名公钥不受信任/);
      const result = await service.restoreBackup({ filename: legacyFilename, acceptUnknownSignerRisk: true });
      assert.equal(result.format, "legacy");
      assert.equal(result.signature.status, "untrusted");
      assert.equal(execFileSync("sqlite3", [currentDb, "SELECT val FROM sample WHERE id=1"]).toString().trim(), "legacy-unknown");
      const signingSetting = JSON.parse(stored.get("sys.db.backup.signingKeys") || "{}");
      assert.deepEqual(signingSetting.trusted, []);
      assert.equal(JSON.stringify(signingSetting).includes(externalKey.publicKeyPem), false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("外层签名与内部Manifest签名身份不一致时拒绝预览与恢复", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-signer-mismatch-"));
    try {
      const { service, signingService, dbConfig } = createServiceFixture(tempDir);
      const currentDb = path.join(tempDir, "current.sqlite");
      const targetDb = path.join(tempDir, "target.sqlite");
      execFileSync("sqlite3", [currentDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'safe');"]);
      execFileSync("sqlite3", [targetDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'should-not-restore');"]);
      dbConfig.database = currentDb;
      const backupDir = path.join(tempDir, "backups");
      await fs.promises.mkdir(backupDir, { recursive: true });
      await service.saveBackupDir(backupDir);
      const localKey = await signingService.ensureSigningKey();
      const manifestKey = createBackupSigningKey();
      const envelopeKey = createBackupSigningKey();
      const rawZipPath = path.join(tempDir, "raw.zip");
      await createBackupArchive({
        dumpPath: targetDb,
        dumpFilename: "target.sqlite",
        dbType: "sqlite",
        outputZipPath: rawZipPath,
        withUpload: false,
        backupSource: "manual",
        signingKey: manifestKey,
        logger,
      });
      const filename = "Mismatch_manual_20261231_120000_abcd1234_v1.48.0_SQLite.zip.cdbk";
      await createBackupEnvelope({
        inputPath: rawZipPath,
        outputPath: path.join(backupDir, filename),
        signingKey: envelopeKey,
        encryptionMode: "none",
      });

      await assert.rejects(() => service.previewBackup({ filename }), /来源身份不一致/);
      await assert.rejects(() => service.restoreBackup({ filename, acceptUnknownSignerRisk: true }), /来源身份不一致/);
      assert.equal(execFileSync("sqlite3", [currentDb, "SELECT val FROM sample WHERE id=1"]).toString().trim(), "safe");
      const backups = await fs.promises.readdir(backupDir);
      assert.equal(
        backups.some(name => /_prerestore_/.test(name)),
        false
      );
      assert.equal(localKey.keyId !== envelopeKey.keyId, true);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("外部来源备份恢复失败时仍使用本机恢复前签名密钥自动回滚", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-unknown-rollback-"));
    try {
      const { service, signingService, dbConfig } = createServiceFixture(tempDir);
      const currentDb = path.join(tempDir, "current.sqlite");
      execFileSync("sqlite3", [currentDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'original-local');"]);
      dbConfig.database = currentDb;
      const backupDir = path.join(tempDir, "backups");
      await fs.promises.mkdir(backupDir, { recursive: true });
      await service.saveBackupDir(backupDir);
      await signingService.ensureSigningKey();
      const externalKey = createBackupSigningKey();
      const corruptDump = path.join(tempDir, "corrupt.sqlite");
      await fs.promises.writeFile(corruptDump, "not a sqlite database");
      const corruptFilename = "ExternalCorrupt_manual_20261231_120000_abcd1234_v1.48.0_SQLite.zip.cdbk";
      const rawZipPath = path.join(tempDir, "external-corrupt.zip");
      await createBackupArchive({
        dumpPath: corruptDump,
        dumpFilename: "corrupt.sqlite",
        dbType: "sqlite",
        outputZipPath: rawZipPath,
        withUpload: false,
        backupSource: "manual",
        signingKey: externalKey,
        logger,
      });
      await createBackupEnvelope({
        inputPath: rawZipPath,
        outputPath: path.join(backupDir, corruptFilename),
        signingKey: externalKey,
        encryptionMode: "none",
      });

      await assert.rejects(() => service.restoreBackup({ filename: corruptFilename, acceptUnknownSignerRisk: true }), /SQLite备份文件格式无效/);
      assert.equal(execFileSync("sqlite3", [currentDb, "SELECT val FROM sample WHERE id=1"]).toString().trim(), "original-local");
      assert.equal(
        (await fs.promises.readdir(backupDir)).some(name => /_prerestore_/.test(name)),
        true
      );
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});
