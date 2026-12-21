import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  assertBackupZipManifestEntry,
  createBackupArchive,
  createBackupSigningKey,
  createDatabaseDump,
  readBackupZipManifest,
  verifyBackupManifestSignature,
  verifyBackupZip,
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

describe("系统备份：纯ZIP归档与签名", () => {
  it("创建未加密ZIP备份清单并可通过公钥验签，缺失签名会被拒绝", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-archive-"));
    try {
      const dumpPath = path.join(tempDir, "database.sqlite");
      const zipPath = path.join(tempDir, "backup.zip");
      await fs.promises.writeFile(dumpPath, "sqlite-dump-content");
      const signingKey = createBackupSigningKey();
      const archive = await createBackupArchive({
        dumpPath,
        dumpFilename: "database.sqlite",
        dbType: "sqlite",
        outputZipPath: zipPath,
        withUpload: false,
        backupSource: "manual",
        certdVersion: "1.48.0",
        signingKey,
        logger,
      });
      assert.equal(archive.manifest.format_version, 1);
      assert.equal(archive.manifest.backup_source, "manual");
      assert.equal(archive.manifest.files.length, 1);
      assert.equal(archive.manifest.files[0].name, "database.sqlite");
      assert.equal(archive.manifest.signature?.key_id, signingKey.keyId);
      assert.equal((archive.manifest as any).certd_commit, undefined);
      assert.equal(JSON.stringify(archive.manifest).includes("encrypt"), false);

      const verified = await verifyBackupZip(zipPath);
      assert.deepEqual(verified, archive.manifest);
      const parsed = await readBackupZipManifest(zipPath);
      assert.equal(verifyBackupManifestSignature(parsed, [signingKey.publicKeyPem]).status, "valid");
      assert.equal(verifyBackupManifestSignature(parsed, []).status, "untrusted");
      await assertBackupZipManifestEntry(zipPath);

      await assert.rejects(
        () =>
          createBackupArchive({
            dumpPath,
            dumpFilename: "database.sqlite",
            dbType: "sqlite",
            outputZipPath: path.join(tempDir, "unsigned.zip"),
            withUpload: false,
            signingKey: undefined as any,
            logger,
          }),
        /缺少备份签名者/
      );
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("系统备份：SQLite备份失败校验", () => {
  const sqliteIt = hasSqlite3Cli() ? it : it.skip;

  sqliteIt("有效SQLite生成带魔数的备份文件，缺失或损坏数据库不会静默成功", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-sqlite-"));
    try {
      const dbPath = path.join(tempDir, "source.sqlite");
      execFileSync("sqlite3", [dbPath, "CREATE TABLE t(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO t VALUES (1, 'ok');"]);
      const outputPath = path.join(tempDir, "backup.sqlite");
      await createDatabaseDump({
        config: { type: "sqlite", database: dbPath },
        outputPath,
        tempDir,
        logger,
      });
      const header = await fs.promises.readFile(outputPath);
      assert.equal(header.subarray(0, 16).toString("ascii"), "SQLite format 3\0");

      const badOutputPath = path.join(tempDir, "bad.sqlite");
      await assert.rejects(
        () =>
          createDatabaseDump({
            config: { type: "sqlite", database: path.join(tempDir, "missing.sqlite") },
            outputPath: badOutputPath,
            tempDir,
            logger,
          }),
        /SQLite数据库文件不存在/
      );
      assert.equal(fs.existsSync(badOutputPath), false);

      const corruptPath = path.join(tempDir, "corrupt.sqlite");
      await fs.promises.writeFile(corruptPath, "not a sqlite database");
      await assert.rejects(
        () =>
          createDatabaseDump({
            config: { type: "sqlite", database: corruptPath },
            outputPath: badOutputPath,
            tempDir,
            logger,
          }),
        /SQLite|database|数据库/i
      );
      assert.equal(fs.existsSync(badOutputPath), false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});
