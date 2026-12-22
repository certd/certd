import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import esmock from "esmock";
import {
  assertBackupArchiveEntry,
  assertBackupZipManifestEntry,
  createBackupArchive,
  createBackupSigningKey,
  createDatabaseDump,
  decryptBackupFile,
  detectBackupEncryption,
  encryptBackupFile,
  extractBackupZipEntryToFile,
  inspectBackupZipEncryption,
  readBackupArchiveManifest,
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

describe("系统备份：加密与解密", () => {
  it("ZIP密码加密备份必须提供正确密码才能校验和提取", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-zip-password-"));
    try {
      const dumpPath = path.join(tempDir, "database.sqlite");
      const zipPath = path.join(tempDir, "backup-encrypt.zip");
      await fs.promises.writeFile(dumpPath, "encrypted-sqlite-dump-content");
      const archive = await createBackupArchive({
        dumpPath,
        dumpFilename: "database.sqlite",
        dbType: "sqlite",
        outputZipPath: zipPath,
        uploadDir: path.join(tempDir, "upload"),
        withUpload: false,
        backupSource: "manual",
        zipPassword: "zip-secret",
        signingKey: createBackupSigningKey(),
        logger,
      });

      assert.equal(await detectBackupEncryption(zipPath), "password");
      assert.equal(await inspectBackupZipEncryption(zipPath), "password");
      await assert.rejects(() => verifyBackupZip(zipPath), /请提供ZIP密码/);
      await assert.rejects(() => verifyBackupZip(zipPath, { password: "wrong-password" }), /密码错误|认证/);
      await assert.rejects(() => readBackupZipManifest(zipPath), /请提供ZIP密码/);
      await assert.rejects(() => readBackupZipManifest(zipPath, { password: "wrong-password" }), /密码错误|认证/);

      const verified = await verifyBackupZip(zipPath, { password: "zip-secret" });
      assert.deepEqual(verified, archive.manifest);
      const manifest = await readBackupZipManifest(zipPath, { password: "zip-secret" });
      assert.equal(manifest.files[0].name, "database.sqlite");
      assert.equal(JSON.stringify(archive.manifest).includes("zip-secret"), false);

      const outputPath = path.join(tempDir, "restored.sqlite");
      await assert.rejects(() => extractBackupZipEntryToFile(zipPath, "database.sqlite", outputPath), /请提供ZIP密码/);
      const extracted = await extractBackupZipEntryToFile(zipPath, "database.sqlite", outputPath, { password: "zip-secret" });
      assert.equal(extracted.sha256, archive.manifest.files[0].sha256);
      assert.equal(await fs.promises.readFile(outputPath, "utf8"), "encrypted-sqlite-dump-content");
      await assertBackupArchiveEntry(zipPath);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("RSA公钥加密备份可通过对应私钥解密，错误私钥和篡改文件会被拒绝", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-rsa-key-"));
    try {
      const dumpPath = path.join(tempDir, "database.sqlite");
      const zipPath = path.join(tempDir, "backup.zip");
      const encryptedPath = path.join(tempDir, "backup-encrypt.zip.enc");
      const decryptedPath = path.join(tempDir, "decrypted.zip");
      await fs.promises.writeFile(dumpPath, "rsa-encrypted-dump-content");
      const archive = await createBackupArchive({
        dumpPath,
        dumpFilename: "database.sqlite",
        dbType: "sqlite",
        outputZipPath: zipPath,
        uploadDir: path.join(tempDir, "upload"),
        withUpload: false,
        backupSource: "manual",
        signingKey: createBackupSigningKey(),
        logger,
      });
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
      await assert.rejects(() => encryptBackupFile({ inputPath: zipPath, outputPath: encryptedPath, publicKey: keyPair.privateKey }), /不能使用私钥/);

      const encrypted = await encryptBackupFile({ inputPath: zipPath, outputPath: encryptedPath, publicKey: keyPair.publicKey });
      assert.equal(encrypted.size, (await fs.promises.stat(encryptedPath)).size);
      assert.equal(await detectBackupEncryption(encryptedPath), "key");
      await assertBackupArchiveEntry(encryptedPath);
      await assert.rejects(() => readBackupArchiveManifest(encryptedPath), /请提供对应私钥/);

      const manifest = await readBackupArchiveManifest(encryptedPath, { privateKey: keyPair.privateKey });
      assert.deepEqual(manifest, archive.manifest);
      await assert.rejects(
        () => decryptBackupFile({ inputPath: encryptedPath, outputPath: decryptedPath, privateKey: otherKeyPair.privateKey }),
        /解密失败/
      );
      assert.equal(fs.existsSync(decryptedPath), false);
      await assert.rejects(
        () => decryptBackupFile({ inputPath: encryptedPath, outputPath: decryptedPath, privateKey: keyPair.publicKey }),
        /不能使用公钥/
      );

      const tamperedPath = path.join(tempDir, "tampered.zip.enc");
      const tampered = await fs.promises.readFile(encryptedPath);
      tampered[tampered.length - 1] ^= 0xff;
      await fs.promises.writeFile(tamperedPath, tampered);
      await assert.rejects(
        () => decryptBackupFile({ inputPath: tamperedPath, outputPath: decryptedPath, privateKey: keyPair.privateKey }),
        /解密失败/
      );
      assert.equal(fs.existsSync(decryptedPath), false);

      const tamperedHeaderPath = path.join(tempDir, "tampered-header.zip.enc");
      const tamperedHeader = await fs.promises.readFile(encryptedPath);
      tamperedHeader[11] ^= 0x01;
      await fs.promises.writeFile(tamperedHeaderPath, tamperedHeader);
      await assert.rejects(
        () => decryptBackupFile({ inputPath: tamperedHeaderPath, outputPath: decryptedPath, privateKey: keyPair.privateKey }),
        /解密失败/
      );
      assert.equal(fs.existsSync(decryptedPath), false);

      await assert.rejects(
        () => encryptBackupFile({ inputPath: zipPath, outputPath: path.join(tempDir, "limit.zip.enc"), publicKey: keyPair.publicKey, limits: { maxArchiveBytes: 10 } }),
        /备份文件大小超过限制/
      );
      assert.equal(fs.existsSync(path.join(tempDir, "limit.zip.enc")), false);
      await assert.rejects(
        () => decryptBackupFile({ inputPath: encryptedPath, outputPath: decryptedPath, privateKey: keyPair.privateKey, limits: { maxArchiveBytes: 10 } }),
        /解密后的备份文件大小超过限制/
      );
      assert.equal(fs.existsSync(decryptedPath), false);

      await decryptBackupFile({ inputPath: encryptedPath, outputPath: decryptedPath, privateKey: keyPair.privateKey });
      assert.deepEqual(await fs.promises.readFile(decryptedPath), await fs.promises.readFile(zipPath));
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("系统备份：RSA加密失败清理", () => {
  const sqliteIt = hasSqlite3Cli() ? it : it.skip;

  sqliteIt("RSA加密阶段失败时清理临时明文ZIP且不生成最终备份", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-key-fail-cleanup-"));
    try {
      const dbPath = path.join(tempDir, "source.sqlite");
      const workDir = path.join(tempDir, "work");
      await fs.promises.mkdir(workDir, { recursive: true });
      execFileSync("sqlite3", [dbPath, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'ok');"]);
      const { prepareDatabaseBackup } = await esmock("./runner.js", {
        "./archive.js": {
          encryptBackupFile: async () => {
            throw new Error("RSA加密模拟失败");
          },
        },
      });
      const keyPair = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      await assert.rejects(
        () =>
          prepareDatabaseBackup({
            config: { type: "sqlite", database: dbPath },
            tempDir: workDir,
            filePrefix: "KeyFail",
            withUpload: false,
            backupKey: keyPair.publicKey,
            uploadDir: path.join(tempDir, "upload"),
            signingKey: createBackupSigningKey(),
            logger,
          }),
        /RSA加密模拟失败/
      );
      const files = await fs.promises.readdir(workDir);
      assert.equal(files.some(name => name.endsWith(".zip") || name.endsWith(".zip.enc")), false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});
