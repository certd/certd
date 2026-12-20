import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  createBackupArchive,
  generateBackupRsaKeyPair,
  listLocalBackupFiles,
  previewBackupArchive,
  resolveBackupFile,
  restoreDatabaseFromBackup,
  runLocalDatabaseBackup,
} from "./index.js";

const logger = { info() {}, warn() {}, error() {} } as any;

function hasSqlite3Cli() {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    return true;
  } catch (e) {
    return false;
  }
}

function createSqliteDb(dbPath: string, value = "original") {
  execFileSync("sqlite3", [dbPath, `CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, '${value}'), (2, 'keep');`]);
}

function querySqlite(dbPath: string, sql: string) {
  return execFileSync("sqlite3", [dbPath, sql]).toString().trim();
}

describe("database backup admin runner and restore", () => {
  const sqliteIt = hasSqlite3Cli() ? it : it.skip;

  sqliteIt("本地备份、列表、预览与无加密恢复流程", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-plain-test-"));
    try {
      const dbPath = path.join(tempDir, "source.sqlite");
      const backupDir = path.join(tempDir, "backups");
      createSqliteDb(dbPath);
      const result = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: dbPath },
        backupDir,
        filePrefix: "Certd_db_backup",
        withUpload: false,
        logger,
      });
      assert.ok(fs.existsSync(result.path));
      assert.equal(result.encryption, "none");
      const listed = await listLocalBackupFiles({ backupDir });
      assert.equal(listed.resolvedDir, backupDir);
      const listedItem = listed.files.find(file => file.name === result.filename);
      assert.ok(listedItem);
      assert.equal(listedItem.encryption, "none");

      const preview = await previewBackupArchive({
        filePath: result.path,
        currentDbType: "sqlite",
        logger,
      } as any);
      assert.equal("needCredential" in preview && preview.needCredential, false);
      assert.equal((preview as any).encryption, "plain");
      assert.equal((preview as any).manifest.database_type, "sqlite");
      assert.equal((preview as any).manifest.backup_source, "manual");
      assert.equal((preview as any).filenameModified, false);
      assert.ok((preview as any).databaseFile.endsWith(".sqlite"));

      execFileSync("sqlite3", [dbPath, "UPDATE sample SET val='modified' WHERE id=1; INSERT INTO sample VALUES (3,'extra');"]);
      assert.equal(querySqlite(dbPath, "SELECT val FROM sample WHERE id=1"), "modified");
      await restoreDatabaseFromBackup({
        filePath: result.path,
        config: { type: "sqlite", database: dbPath },
        logger,
      });
      assert.equal(querySqlite(dbPath, "SELECT val FROM sample WHERE id=1"), "original");
      assert.equal(querySqlite(dbPath, "SELECT COUNT(*) FROM sample"), "2");
      assert.equal(querySqlite(dbPath, "PRAGMA integrity_check"), "ok");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("按文件内容识别ZIP密码加密并支持改名后预览恢复", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-password-test-"));
    try {
      const dbPath = path.join(tempDir, "source.sqlite");
      const backupDir = path.join(tempDir, "backups");
      createSqliteDb(dbPath);
      const result = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: dbPath },
        backupDir,
        backupPassword: "zip-secret-pass",
        withUpload: false,
        logger,
      });
      assert.equal(result.encryption, "password");
      const renamedPath = path.join(backupDir, "misleading-name.bak");
      await fs.promises.rename(result.path, renamedPath);
      const listedAfterRename = await listLocalBackupFiles({ backupDir });
      const renamedItem = listedAfterRename.files.find(file => file.name === "misleading-name.bak");
      assert.ok(renamedItem, "改名后的备份文件内容可识别，应继续展示");
      assert.equal(renamedItem.encryption, "password");
      assert.equal(renamedItem.filenameModified, true);

      const initialPreview = await previewBackupArchive({
        filePath: renamedPath,
        currentDbType: "sqlite",
        logger,
      } as any);
      assert.deepEqual(initialPreview, { needCredential: true, encryption: "password" });
      await assert.rejects(
        () =>
          previewBackupArchive({
            filePath: renamedPath,
            password: "wrong-password",
            currentDbType: "sqlite",
            logger,
          } as any),
        /密码错误|认证失败/
      );
      const preview = await previewBackupArchive({
        filePath: renamedPath,
        password: "zip-secret-pass",
        currentDbType: "sqlite",
        logger,
      } as any);
      assert.equal((preview as any).encryption, "password");
      assert.equal((preview as any).filenameModified, true);
      assert.equal((preview as any).manifest.database_type, "sqlite");

      execFileSync("sqlite3", [dbPath, "DELETE FROM sample WHERE id=2;"]);
      await restoreDatabaseFromBackup({
        filePath: renamedPath,
        config: { type: "sqlite", database: dbPath },
        password: "zip-secret-pass",
        logger,
      });
      assert.equal(querySqlite(dbPath, "SELECT COUNT(*) FROM sample"), "2");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("按文件内容识别RSA密钥加密并支持改名后预览恢复", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-key-test-"));
    try {
      const dbPath = path.join(tempDir, "source.sqlite");
      const backupDir = path.join(tempDir, "backups");
      createSqliteDb(dbPath);
      const keyPair = await generateBackupRsaKeyPair(2048, "key-pass-123");
      const otherKeyPair = await generateBackupRsaKeyPair(2048);
      const result = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: dbPath },
        backupDir,
        backupKey: keyPair.publicKey,
        withUpload: false,
        logger,
      });
      assert.equal(result.encryption, "key");
      const renamedPath = path.join(backupDir, "misleading-name.zip");
      await fs.promises.rename(result.path, renamedPath);
      const listedAfterRename = await listLocalBackupFiles({ backupDir });
      assert.equal(listedAfterRename.files.find(file => file.name === "misleading-name.zip")?.encryption, "key");

      const initialPreview = await previewBackupArchive({
        filePath: renamedPath,
        currentDbType: "sqlite",
        logger,
      } as any);
      assert.deepEqual(initialPreview, { needCredential: true, encryption: "key" });
      await assert.rejects(
        () =>
          previewBackupArchive({
            filePath: renamedPath,
            privateKey: otherKeyPair.privateKey,
            currentDbType: "sqlite",
            logger,
          } as any),
        /解密失败|私钥不匹配/
      );
      const preview = await previewBackupArchive({
        filePath: renamedPath,
        privateKey: keyPair.privateKey,
        privateKeyPassphrase: "key-pass-123",
        currentDbType: "sqlite",
        logger,
      } as any);
      assert.equal((preview as any).encryption, "key");
      assert.equal((preview as any).manifest.database_type, "sqlite");

      execFileSync("sqlite3", [dbPath, "UPDATE sample SET val='changed';"]);
      await restoreDatabaseFromBackup({
        filePath: renamedPath,
        config: { type: "sqlite", database: dbPath },
        privateKey: keyPair.privateKey,
        privateKeyPassphrase: "key-pass-123",
        logger,
      });
      assert.equal(querySqlite(dbPath, "SELECT val FROM sample WHERE id=1"), "original");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("备份文件名拒绝路径穿越且列表仅返回普通备份文件", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-path-test-"));
    try {
      await assert.rejects(() => resolveBackupFile(tempDir, "../secret.zip"), /文件名不合法/);
      await assert.rejects(() => resolveBackupFile(tempDir, "sub/secret.zip"), /文件名不合法/);
      await fs.promises.writeFile(path.join(tempDir, "readme.txt"), "x");
      await fs.promises.writeFile(path.join(tempDir, "valid.zip"), "zip");
      const target = path.join(tempDir, "real.zip");
      await fs.promises.writeFile(target, "real");
      await fs.promises.symlink(target, path.join(tempDir, "link.zip"));
      const listed = await listLocalBackupFiles({ backupDir: tempDir });
      assert.deepEqual(
        listed.files.map(file => file.name).sort(),
        ["real.zip", "valid.zip"]
      );
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("MySQL恢复命令使用默认配置文件与标准输入且不暴露密码", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-mysql-restore-test-"));
    const originalPath = process.env.PATH;
    try {
      const binDir = path.join(tempDir, "bin");
      await fs.promises.mkdir(binDir);
      const argsLog = path.join(tempDir, "mysql-args.log");
      const stdinLog = path.join(tempDir, "mysql-stdin.sql");
      const script = `#!/bin/sh
case " $* " in
  *" --version "*) echo "mysql  Ver 8.4.13 for Linux on x86_64"; exit 0 ;;
esac
printf '%s\\n' "$@" > "${argsLog}"
cat > "${stdinLog}"
`;
      await fs.promises.writeFile(path.join(binDir, "mysql"), script, { mode: 0o755 });
      process.env.PATH = `${binDir}:${originalPath}`;
      const dumpPath = path.join(tempDir, "source.sql");
      const dumpContent = "CREATE TABLE sample(id INT PRIMARY KEY); INSERT INTO sample VALUES (1);\n";
      await fs.promises.writeFile(dumpPath, dumpContent);
      const zipPath = path.join(tempDir, "backup.zip");
      await createBackupArchive({
        dumpPath,
        dumpFilename: "Certd_db_backup_MySQL.sql",
        dbType: "mysql",
        outputZipPath: zipPath,
        withUpload: false,
        logger,
      });
      await restoreDatabaseFromBackup({
        filePath: zipPath,
        config: { type: "mysql", host: "db.local", port: 3306, username: "backup", password: "mysql-secret-pass", database: "certd" },
        logger,
      });
      const argsText = await fs.promises.readFile(argsLog, "utf8");
      assert.ok(argsText.includes("--defaults-file="));
      assert.ok(argsText.includes("--database") || argsText.includes("certd"));
      assert.ok(argsText.includes("--ssl-mode=DISABLED"));
      assert.equal(argsText.includes("mysql-secret-pass"), false);
      assert.equal(await fs.promises.readFile(stdinLog, "utf8"), dumpContent);
    } finally {
      process.env.PATH = originalPath;
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("PostgreSQL恢复命令使用psql隔离环境且不暴露密码", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-pg-restore-test-"));
    try {
      const binDir = path.join(tempDir, "bin");
      await fs.promises.mkdir(binDir);
      const argsLog = path.join(tempDir, "psql-args.log");
      const copiedDump = path.join(tempDir, "psql-input.sql");
      const pgDumpPath = path.join(binDir, "pg_dump");
      await fs.promises.writeFile(pgDumpPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const psqlScript = `#!/bin/sh
printf '%s\\n' "$@" > "${argsLog}"
for arg in "$@"; do
  case "$arg" in
    --file=*) cp "\${arg#--file=}" "${copiedDump}" ;;
  esac
done
`;
      await fs.promises.writeFile(path.join(binDir, "psql"), psqlScript, { mode: 0o755 });
      const dumpPath = path.join(tempDir, "source.sql");
      const dumpContent = "SET statement_timeout = 0;\nCREATE TABLE sample(id INT PRIMARY KEY);\n";
      await fs.promises.writeFile(dumpPath, dumpContent);
      const zipPath = path.join(tempDir, "backup.zip");
      await createBackupArchive({
        dumpPath,
        dumpFilename: "Certd_db_backup_PostgreSQL.sql",
        dbType: "postgres",
        outputZipPath: zipPath,
        withUpload: false,
        logger,
      });
      await restoreDatabaseFromBackup({
        filePath: zipPath,
        config: { type: "postgres", host: "pg.local", port: 5432, username: "backup", password: "pg-secret-pass", database: "certd" },
        pgDumpPath,
        logger,
      });
      const argsText = await fs.promises.readFile(argsLog, "utf8");
      assert.ok(argsText.includes("--no-password"));
      assert.ok(argsText.includes("ON_ERROR_STOP=1"));
      assert.ok(argsText.includes("--single-transaction"));
      assert.ok(argsText.includes("--host=pg.local"));
      assert.ok(argsText.includes("--dbname=certd"));
      assert.equal(argsText.includes("pg-secret-pass"), false);
      const restoredSql = await fs.promises.readFile(copiedDump, "utf8");
      assert.ok(restoredSql.startsWith("DROP SCHEMA IF EXISTS public CASCADE;\nCREATE SCHEMA public;\n"));
      assert.ok(restoredSql.endsWith(dumpContent));
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("恢复时上传文件默认解压到 upload-yyyymmdd，支持覆盖恢复 data/upload", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-upload-restore-test-"));
    try {
      const sourceDb = path.join(tempDir, "source.sqlite");
      const targetDb = path.join(tempDir, "target.sqlite");
      const backupDir = path.join(tempDir, "backups");
      const uploadSrc = path.join(tempDir, "source-upload");
      const dataDir = path.join(tempDir, "data");
      createSqliteDb(sourceDb, "backup-db");
      execFileSync("sqlite3", [targetDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'old-db');"]);
      await fs.promises.mkdir(path.join(uploadSrc, "private"), { recursive: true });
      await fs.promises.writeFile(path.join(uploadSrc, "private", "a.txt"), "upload-file-a");
      await fs.promises.writeFile(path.join(uploadSrc, "root.txt"), "upload-root");
      const existingUploadDir = path.join(dataDir, "upload");
      await fs.promises.mkdir(path.join(existingUploadDir, "private"), { recursive: true });
      await fs.promises.writeFile(path.join(existingUploadDir, "private", "a.txt"), "old-upload-a");
      await fs.promises.writeFile(path.join(existingUploadDir, "root.txt"), "old-root");

      const backup = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: sourceDb },
        backupDir,
        uploadDir: uploadSrc,
        withUpload: true,
        logger,
      });
      const uploadEntry = backup.filename;
      assert.ok(uploadEntry);

      const stagedResult: any = await restoreDatabaseFromBackup({
        filePath: backup.path,
        config: { type: "sqlite", database: targetDb },
        dataDir,
        overwriteUploads: false,
        logger,
      });
      assert.equal(stagedResult.uploads.mode, "staging");
      assert.equal(stagedResult.uploads.fileCount, 2);
      const stagedFolderName = path.basename(stagedResult.uploads.dir);
      assert.match(stagedFolderName, /^upload-\d{8}$/);
      assert.equal(await fs.promises.readFile(path.join(stagedResult.uploads.dir, "private", "a.txt"), "utf8"), "upload-file-a");
      assert.equal(await fs.promises.readFile(path.join(stagedResult.uploads.dir, "root.txt"), "utf8"), "upload-root");
      assert.equal(await fs.promises.readFile(path.join(existingUploadDir, "private", "a.txt"), "utf8"), "old-upload-a");
      assert.equal(await fs.promises.readFile(path.join(existingUploadDir, "root.txt"), "utf8"), "old-root");
      assert.equal(querySqlite(targetDb, "SELECT val FROM sample WHERE id=1"), "backup-db");

      const overwriteResult: any = await restoreDatabaseFromBackup({
        filePath: backup.path,
        config: { type: "sqlite", database: targetDb },
        dataDir,
        overwriteUploads: true,
        logger,
      });
      assert.equal(overwriteResult.uploads.mode, "overwrite");
      assert.equal(overwriteResult.uploads.dir, existingUploadDir);
      assert.equal(await fs.promises.readFile(path.join(existingUploadDir, "private", "a.txt"), "utf8"), "upload-file-a");
      assert.equal(await fs.promises.readFile(path.join(existingUploadDir, "root.txt"), "utf8"), "upload-root");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});
