import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DbBackupSettingService } from "./db-backup-setting-service.js";
import {
  getPrerestoreBackupPassword,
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

describe("DbBackupSettingService 恢复前自动加密备份", () => {
  const sqliteIt = hasSqlite3Cli() ? it : it.skip;

  sqliteIt("恢复前自动生成内部密码加密备份，且该备份可通过内部密码自动预览和恢复", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-setting-service-test-"));
    try {
      const currentDb = path.join(tempDir, "current.sqlite");
      const targetDb = path.join(tempDir, "target.sqlite");
      const backupDir = path.join(tempDir, "backups");
      const dataDir = path.join(tempDir, "data");
      createSqliteDb(currentDb, "before-restore");
      createSqliteDb(targetDb, "target-backup");

      const targetBackup = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: targetDb },
        backupDir,
        withUpload: false,
        logger,
      });

      const service = new DbBackupSettingService();
      (service as any).dbAdapter = {
        getBackupConfig() {
          return { type: "sqlite", database: currentDb };
        },
      };
      service.dataDir = dataDir;

      const result: any = await service.restoreBackup({ dir: backupDir, filename: targetBackup.filename });
      assert.ok(result.preRestoreBackup);
      assert.match(result.preRestoreBackup.filename, /^Certd_db_backup_prerestore_.*-encrypt\.zip$/);
      assert.equal(result.preRestoreBackup.encryption, "password");
      assert.ok(fs.existsSync(result.preRestoreBackup.path));
      assert.equal(querySqlite(currentDb, "SELECT val FROM sample WHERE id=1"), "target-backup");

      const password = await getPrerestoreBackupPassword(dataDir);
      assert.equal(await getPrerestoreBackupPassword(dataDir), password, "已存在时应继续复用旧密码");
      const listed = await listLocalBackupFiles({ backupDir });
      const preItem = listed.files.find(file => file.name === result.preRestoreBackup.filename);
      assert.ok(preItem);
      assert.equal(preItem.encryption, "password");

      const preview: any = await service.previewBackup({ dir: backupDir, filename: result.preRestoreBackup.filename });
      assert.equal(preview.needCredential, false);
      assert.equal(preview.encryption, "password");
      assert.equal(preview.manifest.backup_source, "prerestore");
      assert.equal(preview.manifest.database_summary.admin_mode, "saas");

      const checkDb = path.join(tempDir, "check.sqlite");
      execFileSync("sqlite3", [checkDb, "PRAGMA user_version=0;"]);
      await restoreDatabaseFromBackup({
        filePath: result.preRestoreBackup.path,
        config: { type: "sqlite", database: checkDb },
        fallbackPassword: password,
        logger,
      });
      assert.equal(querySqlite(checkDb, "SELECT val FROM sample WHERE id=1"), "before-restore");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});
