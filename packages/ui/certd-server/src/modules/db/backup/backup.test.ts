import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Writable } from "node:stream";
import esmock from "esmock";
import { Uint8ArrayReader, ZipWriter } from "@zip.js/zip.js";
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
  listBackupZipEntries,
  loadBackupPrivateKey,
  loadBackupPublicKey,
  readBackupArchiveManifest,
  readBackupZipManifest,
  verifyBackupManifestSignature,
  verifyBackupZip,
} from "./index.js";

const logger = { info() {}, warn() {}, error() {} } as any;

function derLength(length: number) {
  if (length < 128) {
    return Buffer.from([length]);
  }
  const bytes: number[] = [];
  let value = length;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derInteger(buffer: Buffer) {
  let data = buffer;
  if (data[0] & 0x80) {
    data = Buffer.concat([Buffer.from([0]), data]);
  }
  return Buffer.concat([Buffer.from([0x02]), derLength(data.length), data]);
}

function buildSyntheticRsaModulus(modulusBits: number) {
  const modulus = Buffer.alloc(Math.ceil(modulusBits / 8), 0x11);
  const remainder = modulusBits % 8;
  const topBit = remainder === 0 ? 0x80 : 1 << (remainder - 1);
  modulus[0] = topBit | 0x01;
  return modulus;
}

function buildSyntheticRsaPublicKeyPem(modulusBits: number) {
  const modulus = buildSyntheticRsaModulus(modulusBits);
  const rsaPublicKey = Buffer.concat([derInteger(modulus), derInteger(Buffer.from([0x01, 0x00, 0x01]))]);
  const rsaPublicKeySeq = Buffer.concat([Buffer.from([0x30]), derLength(rsaPublicKey.length), rsaPublicKey]);
  const algorithm = Buffer.from("06092a864886f70d0101010500", "hex");
  const algorithmSeq = Buffer.concat([Buffer.from([0x30]), derLength(algorithm.length), algorithm]);
  const bitString = Buffer.concat([Buffer.from([0x03]), derLength(rsaPublicKeySeq.length + 1), Buffer.from([0x00]), rsaPublicKeySeq]);
  const spki = Buffer.concat([algorithmSeq, bitString]);
  const spkiSeq = Buffer.concat([Buffer.from([0x30]), derLength(spki.length), spki]);
  const base64 = spkiSeq.toString("base64").match(/.{1,64}/g) || [];
  return `-----BEGIN PUBLIC KEY-----\n${base64.join("\n")}\n-----END PUBLIC KEY-----\n`;
}

function buildSyntheticRsaPrivateKeyPem(modulusBits: number) {
  const modulus = buildSyntheticRsaModulus(modulusBits);
  const parts = [
    derInteger(Buffer.from([0])),
    derInteger(modulus),
    derInteger(Buffer.from([0x01, 0x00, 0x01])),
    derInteger(Buffer.from([1])),
    derInteger(Buffer.from([2])),
    derInteger(Buffer.from([3])),
    derInteger(Buffer.from([1])),
    derInteger(Buffer.from([1])),
    derInteger(Buffer.from([1])),
  ];
  const body = Buffer.concat(parts);
  const seq = Buffer.concat([Buffer.from([0x30]), derLength(body.length), body]);
  const base64 = seq.toString("base64").match(/.{1,64}/g) || [];
  return `-----BEGIN RSA PRIVATE KEY-----\n${base64.join("\n")}\n-----END RSA PRIVATE KEY-----\n`;
}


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

  it("保留数据库原文件名和上传目录结构", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-archive-paths-"));
    try {
      const dumpPath = path.join(tempDir, "db.sqlite");
      const uploadDir = path.join(tempDir, "upload");
      const uploadFilePath = path.join(uploadDir, "nested", "file.txt");
      const zipPath = path.join(tempDir, "backup.zip");
      await fs.promises.mkdir(path.dirname(uploadFilePath), { recursive: true });
      await fs.promises.writeFile(dumpPath, "sqlite-dump-content");
      await fs.promises.writeFile(uploadFilePath, "upload-content");
      const signingKey = createBackupSigningKey();

      const archive = await createBackupArchive({
        dumpPath,
        dumpFilename: "db.sqlite",
        dbType: "sqlite",
        outputZipPath: zipPath,
        uploadDir,
        withUpload: true,
        signingKey,
        logger,
      });

      assert.deepEqual(
        archive.manifest.files.map(file => file.name).sort(),
        ["db.sqlite"]
      );
      const verifiedManifest = await verifyBackupZip(zipPath);
      assert.deepEqual(verifiedManifest.files.map(file => file.name), ["db.sqlite"]);
      assert.deepEqual(
        (await listBackupZipEntries(zipPath)).map(file => file.name).sort(),
        ["db.sqlite", "manifest.json", "upload/nested/file.txt"]
      );
      const extractedUploadPath = path.join(tempDir, "upload-extracted.txt");
      await extractBackupZipEntryToFile(zipPath, "upload/nested/file.txt", extractedUploadPath);
      assert.equal(await fs.promises.readFile(extractedUploadPath, "utf8"), "upload-content");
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
        /保留字段无效/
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

  it("RSA加密文件异常口令、篡改、截断、非法头部与大小限制均被拒绝且不留下明文输出", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-rsa-errors-"));
    try {
      const inputPath = path.join(tempDir, "input.zip");
      const encryptedPath = path.join(tempDir, "data.zip.enc");
      await fs.promises.writeFile(inputPath, Buffer.from("rsa-test-content-".repeat(200)));
      const keyPair = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const otherPair = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      await encryptBackupFile({ inputPath, outputPath: encryptedPath, publicKey: keyPair.publicKey });
      const buffer = await fs.promises.readFile(encryptedPath);
      const wrappedKeyLength = buffer.readUInt32BE(12);
      const cipherOffset = 28 + wrappedKeyLength;
      let outputIndex = 0;
      const assertDecryptRejected = async (input: string, pattern: RegExp, privateKey = keyPair.privateKey, passphrase?: string) => {
        const outputPath = path.join(tempDir, `decrypted-${outputIndex++}.zip`);
        await assert.rejects(() => decryptBackupFile({ inputPath: input, outputPath, privateKey, passphrase }), pattern);
        assert.equal(fs.existsSync(outputPath), false);
      };

      await assertDecryptRejected(encryptedPath, /解密失败/, otherPair.privateKey);
      const longKeyPair = crypto.generateKeyPairSync("rsa", {
        modulusLength: 3072,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      await assertDecryptRejected(encryptedPath, /密钥长度与私钥不匹配/, longKeyPair.privateKey);

      const passKeyPair = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "correct-pass" },
      });
      const passEncryptedPath = path.join(tempDir, "pass.zip.enc");
      await encryptBackupFile({ inputPath, outputPath: passEncryptedPath, publicKey: passKeyPair.publicKey });
      await assertDecryptRejected(passEncryptedPath, /私钥格式无效|口令错误|解密失败/, passKeyPair.privateKey);
      await assertDecryptRejected(passEncryptedPath, /私钥格式无效|口令错误|解密失败/, passKeyPair.privateKey, "wrong-pass");
      const passOutput = path.join(tempDir, "pass-decrypted.zip");
      await decryptBackupFile({ inputPath: passEncryptedPath, outputPath: passOutput, privateKey: passKeyPair.privateKey, passphrase: "correct-pass" });
      assert.deepEqual(await fs.promises.readFile(passOutput), await fs.promises.readFile(inputPath));

      const writeTampered = async (name: string, offset: number, xor = 0xff) => {
        const tampered = Buffer.from(buffer);
        tampered[offset] ^= xor;
        const target = path.join(tempDir, name);
        await fs.promises.writeFile(target, tampered);
        return target;
      };
      await assertDecryptRejected(await writeTampered("tamper-wrapped.zip.enc", 28 + wrappedKeyLength - 1), /解密失败/);
      await assertDecryptRejected(await writeTampered("tamper-iv.zip.enc", 16), /解密失败/);
      await assertDecryptRejected(await writeTampered("tamper-cipher.zip.enc", cipherOffset), /解密失败/);
      await assertDecryptRejected(await writeTampered("tamper-tag.zip.enc", buffer.length - 1), /解密失败/);
      await assertDecryptRejected(await writeTampered("bad-version.zip.enc", 8), /不支持的加密备份文件版本或算法/);
      await assertDecryptRejected(await writeTampered("bad-cipher.zip.enc", 9), /不支持的加密备份文件版本或算法/);
      await assertDecryptRejected(await writeTampered("bad-keyalg.zip.enc", 10), /不支持的加密备份文件版本或算法/);
      await assertDecryptRejected(await writeTampered("bad-reserved.zip.enc", 11), /保留字段无效/);
      const truncatedPath = path.join(tempDir, "truncated.zip.enc");
      await fs.promises.writeFile(truncatedPath, buffer.subarray(0, 40));
      await assertDecryptRejected(truncatedPath, /不完整或已损坏/);

      const largeInput = path.join(tempDir, "large-input.bin");
      const largeEncrypted = path.join(tempDir, "large.zip.enc");
      await fs.promises.writeFile(largeInput, crypto.randomBytes(20000));
      await encryptBackupFile({ inputPath: largeInput, outputPath: largeEncrypted, publicKey: keyPair.publicKey });
      const limitedOutput = path.join(tempDir, "limited-output.bin");
      await assert.rejects(
        () => decryptBackupFile({ inputPath: largeEncrypted, outputPath: limitedOutput, privateKey: keyPair.privateKey, limits: { maxArchiveBytes: 1 } }),
        /加密备份文件大小超过限制/
      );
      assert.equal(fs.existsSync(limitedOutput), false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });


describe("系统备份：ZIP混合加密拒绝", () => {
  async function writeZip(zipPath: string, entries: Array<{ name: string; content: Buffer; encrypted: boolean }>) {
    const outputStream = fs.createWriteStream(zipPath, { flags: "wx", mode: 0o600 });
    const zipWriter = new ZipWriter(Writable.toWeb(outputStream) as unknown as WritableStream, { useWebWorkers: false, bufferedWrite: false });
    for (const entry of entries) {
      const options: any = { uncompressedSize: entry.content.length };
      if (entry.encrypted) {
        options.password = "mixed-secret";
        options.encryptionStrength = 3;
        options.zipCrypto = false;
      }
      await zipWriter.add(entry.name, new Uint8ArrayReader(entry.content), options);
    }
    await zipWriter.close();
    if (!outputStream.closed) {
      await new Promise<void>((resolve, reject) => {
        outputStream.once("close", () => resolve());
        outputStream.once("error", reject);
      });
    }
  }

  function buildManifest(dbContent: Buffer) {
    return Buffer.from(
      JSON.stringify({
        format_version: 1,
        database_type: "sqlite",
        created_at: new Date().toISOString(),
        files: [{ name: "database.sqlite", size: dbContent.length, sha256: crypto.createHash("sha256").update(dbContent).digest("hex") }],
      }),
      "utf8"
    );
  }

  it("manifest加密/数据库明文、manifest明文/数据库加密、上传文件明文均被拒绝，全部加密正常", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-mixed-encryption-"));
    try {
      const dbContent = Buffer.from("sqlite-data");
      const manifest = buildManifest(dbContent);
      const cases = [
        {
          name: "manifest-encrypted-db-plain.zip",
          entries: [
            { name: "manifest.json", content: manifest, encrypted: true },
            { name: "database.sqlite", content: dbContent, encrypted: false },
          ],
        },
        {
          name: "manifest-plain-db-encrypted.zip",
          entries: [
            { name: "manifest.json", content: manifest, encrypted: false },
            { name: "database.sqlite", content: dbContent, encrypted: true },
          ],
        },
        {
          name: "upload-plain.zip",
          entries: [
            { name: "manifest.json", content: manifest, encrypted: true },
            { name: "database.sqlite", content: dbContent, encrypted: true },
            { name: "upload-20261222/upload.txt", content: Buffer.from("upload"), encrypted: false },
          ],
        },
      ];
      for (const item of cases) {
        const zipPath = path.join(tempDir, item.name);
        await writeZip(zipPath, item.entries);
        assert.equal(await detectBackupEncryption(zipPath), "unknown", item.name);
        await assert.rejects(() => inspectBackupZipEncryption(zipPath), /混合加密/, item.name);
        await assert.rejects(() => readBackupZipManifest(zipPath, { password: "mixed-secret" }), /混合加密/, item.name);
        await assert.rejects(() => verifyBackupZip(zipPath, { password: "mixed-secret" }), /混合加密/, item.name);
        const outputPath = path.join(tempDir, `${item.name}.out`);
        await assert.rejects(
          () => extractBackupZipEntryToFile(zipPath, "database.sqlite", outputPath, { password: "mixed-secret" }),
          /混合加密/,
          item.name
        );
        assert.equal(fs.existsSync(outputPath), false);
      }

      const allEncryptedPath = path.join(tempDir, "all-encrypted.zip");
      await writeZip(allEncryptedPath, [
        { name: "manifest.json", content: manifest, encrypted: true },
        { name: "database.sqlite", content: dbContent, encrypted: true },
      ]);
      assert.equal(await detectBackupEncryption(allEncryptedPath), "password");
      assert.equal(await inspectBackupZipEncryption(allEncryptedPath), "password");
      const verified = await verifyBackupZip(allEncryptedPath, { password: "mixed-secret" });
      assert.equal(verified.format_version, 1);
      const extractedPath = path.join(tempDir, "all-encrypted.out");
      const extracted = await extractBackupZipEntryToFile(allEncryptedPath, "database.sqlite", extractedPath, { password: "mixed-secret" });
      assert.equal(extracted.size, dbContent.length);
      assert.deepEqual(await fs.promises.readFile(extractedPath), dbContent);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});


  it("RSA公钥和私钥统一限制2048至8192位，8192位通过、超上限拒绝", () => {
    assert.equal(loadBackupPublicKey(buildSyntheticRsaPublicKeyPem(8192)).asymmetricKeyDetails?.modulusLength, 8192);
    assert.equal(loadBackupPrivateKey(buildSyntheticRsaPrivateKeyPem(8192)).asymmetricKeyDetails?.modulusLength, 8192);
    assert.throws(() => loadBackupPublicKey(buildSyntheticRsaPublicKeyPem(8256)), /公钥长度超过限制.*8192/);
    assert.throws(() => loadBackupPrivateKey(buildSyntheticRsaPrivateKeyPem(8256)), /私钥长度超过限制.*8192/);
    assert.throws(() => loadBackupPublicKey(buildSyntheticRsaPublicKeyPem(2047)), /公钥长度不足.*2048/);
    assert.throws(() => loadBackupPrivateKey(buildSyntheticRsaPrivateKeyPem(2047)), /私钥长度不足.*2048/);
  });

});
