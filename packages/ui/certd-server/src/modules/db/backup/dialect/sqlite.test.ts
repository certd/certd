import assert from "node:assert/strict";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DbBackupConfig } from "../common.js";
import { sqliteBackup, sqliteRestore } from "./sqlite.js";

const logger = { info() {}, warn() {}, error() {} } as any;

describe("SQLite备份恢复方言", () => {
  it("通过better-sqlite3生成一致性备份并恢复数据库内容", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-sqlite-dialect-"));
    const sourcePath = path.join(tempDir, "source.sqlite");
    const backupPath = path.join(tempDir, "backup.sqlite");
    const targetPath = path.join(tempDir, "target.sqlite");
    try {
      const source = new Database(sourcePath);
      source.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT NOT NULL); INSERT INTO sample VALUES (1, 'backup-value');");
      source.close();

      const config: DbBackupConfig = { type: "sqlite", database: sourcePath };
      await sqliteBackup.backup({ config, outputPath: backupPath, tempDir, logger });

      const target = new Database(targetPath);
      target.exec("CREATE TABLE old_data (value TEXT); INSERT INTO old_data VALUES ('old-value');");
      target.close();

      await sqliteRestore.restore({ dumpPath: backupPath, config: { type: "sqlite", database: targetPath }, tempDir, logger });
      const restored = new Database(targetPath, { readonly: true });
      try {
        assert.deepEqual(restored.prepare("SELECT id, value FROM sample").get(), { id: 1, value: "backup-value" });
        assert.equal(restored.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name = 'old_data'").get()?.count, 0);
      } finally {
        restored.close();
      }
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});
