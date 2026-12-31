import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import esmock from "esmock";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { runCli, safeOutputPath } from "./backup-cli.js";
import { createBackupArchive, createBackupEnvelope, createBackupSigningKey, encryptBackupFile } from "./index.js";

const logger = { info() {}, warn() {}, error() {} } as any;

async function captureCli(argv: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await runCli(argv, {
    stdout: line => stdout.push(line),
    stderr: line => stderr.push(line),
  });
  return {
    exitCode,
    stdout: stdout.join("\n"),
    stderr: stderr.join("\n"),
  };
}

describe("离线备份校验 CLI", () => {
  let root = "";
  let fixtures: any;

  before(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-cli-"));
    const sourceDir = path.join(root, "source");
    const uploadDir = path.join(sourceDir, "upload");
    await fs.promises.mkdir(path.join(uploadDir, "nested"), { recursive: true });
    const dumpPath = path.join(sourceDir, "database.sqlite");
    await fs.promises.writeFile(dumpPath, "sqlite-dump-content");
    await fs.promises.writeFile(path.join(uploadDir, "config.json"), '{"env":"prod"}');
    await fs.promises.writeFile(path.join(uploadDir, "nested", "note.txt"), "nested-note");

    const signingKey = createBackupSigningKey();
    const unknownKey = createBackupSigningKey();
    const encryptionKeyPair = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const wrongEncryptionKeyPair = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const trustedKeyFile = path.join(root, "trusted-public.pem");
    const unknownKeyFile = path.join(root, "unknown-public.pem");
    const privateKeyFile = path.join(root, "private.pem");
    const wrongPrivateKeyFile = path.join(root, "wrong-private.pem");
    await fs.promises.writeFile(trustedKeyFile, signingKey.publicKeyPem);
    await fs.promises.writeFile(unknownKeyFile, unknownKey.publicKeyPem);
    await fs.promises.writeFile(privateKeyFile, encryptionKeyPair.privateKey);
    await fs.promises.writeFile(wrongPrivateKeyFile, wrongEncryptionKeyPair.privateKey);

    const plainZip = path.join(root, "plain.zip");
    await createBackupArchive({
      dumpPath,
      dumpFilename: "database.sqlite",
      dbType: "sqlite",
      outputZipPath: plainZip,
      uploadDir,
      withUpload: true,
      backupSource: "manual",
      signingKey,
      logger,
    });
    const plainEnvelope = path.join(root, "plain.zip.cdbk");
    await createBackupEnvelope({ inputPath: plainZip, outputPath: plainEnvelope, signingKey, encryptionMode: "none" });

    const passwordZip = path.join(root, "password.zip");
    await createBackupArchive({
      dumpPath,
      dumpFilename: "database.sqlite",
      dbType: "sqlite",
      outputZipPath: passwordZip,
      uploadDir,
      withUpload: true,
      backupSource: "manual",
      zipPassword: "secret-pass",
      signingKey,
      logger,
    });
    const passwordEnvelope = path.join(root, "password.zip.cdbk");
    await createBackupEnvelope({ inputPath: passwordZip, outputPath: passwordEnvelope, signingKey, encryptionMode: "password" });

    const keyZip = path.join(root, "key.zip");
    await createBackupArchive({
      dumpPath,
      dumpFilename: "database.sqlite",
      dbType: "sqlite",
      outputZipPath: keyZip,
      uploadDir,
      withUpload: true,
      backupSource: "manual",
      signingKey,
      logger,
    });
    const keyPayload = path.join(root, "key.zip.enc");
    await encryptBackupFile({ inputPath: keyZip, outputPath: keyPayload, publicKey: encryptionKeyPair.publicKey });
    const keyEnvelope = path.join(root, "key.enc.cdbk");
    await createBackupEnvelope({ inputPath: keyPayload, outputPath: keyEnvelope, signingKey, encryptionMode: "key" });

    const tamperedEnvelope = path.join(root, "tampered.zip.cdbk");
    const envelopeBytes = await fs.promises.readFile(plainEnvelope);
    const payloadLength = Number(envelopeBytes.readBigUInt64BE(10));
    envelopeBytes[18 + Math.min(100, Math.max(0, payloadLength - 1))] ^= 0xff;
    await fs.promises.writeFile(tamperedEnvelope, envelopeBytes);

    const unsafeZip = path.join(root, "unsafe.zip");
    const zipWriter = new ZipWriter(new Uint8ArrayWriter());
    await zipWriter.add("../escape.txt", new Uint8ArrayReader(Buffer.from("evil")));
    const unsafeZipBytes = await zipWriter.close();
    await fs.promises.writeFile(unsafeZip, unsafeZipBytes);

    fixtures = {
      sourceDir,
      dumpPath,
      dumpContent: "sqlite-dump-content",
      uploadDir,
      signingKey,
      trustedKeyFile,
      unknownKeyFile,
      privateKeyFile,
      wrongPrivateKeyFile,
      plainZip,
      plainEnvelope,
      passwordEnvelope,
      keyEnvelope,
      tamperedEnvelope,
      unsafeZip,
      legacyZip: plainZip,
    };
  });

  after(async () => {
    if (root) {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  it("正确公钥验签退出码为 0 且 JSON 输出稳定", async () => {
    const result = await captureCli(["verify", fixtures.plainEnvelope, "--public-key", fixtures.trustedKeyFile, "--json"]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stderr, "");
    const report = JSON.parse(result.stdout);
    assert.equal(report.format, "envelope");
    assert.equal(report.formatVersion, 1);
    assert.equal(report.signatureAlgorithm, "PS256");
    assert.equal(report.signatureVerified, true);
    assert.equal(report.payloadVerified, true);
    assert.equal(report.trusted, true);
    assert.equal(report.keyId, fixtures.signingKey.keyId);
  });

  it("未知公钥或未提供公钥返回退出码 2", async () => {
    const unknown = await captureCli(["verify", fixtures.plainEnvelope, "--public-key", fixtures.unknownKeyFile]);
    assert.equal(unknown.exitCode, 2);
    assert.match(unknown.stderr, /公钥不受信任/);
    assert.equal(unknown.stdout, "");

    const missing = await captureCli(["verify", fixtures.plainEnvelope, "--json"]);
    assert.equal(missing.exitCode, 2);
    assert.match(missing.stderr, /公钥不受信任/);
  });

  it("篡改 Payload 返回退出码 1", async () => {
    const result = await captureCli(["verify", fixtures.tamperedEnvelope, "--public-key", fixtures.trustedKeyFile, "--json"]);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /外层签名校验失败/);
  });

  it("错误密码和错误 RSA 私钥返回退出码 1", async () => {
    const wrongPassword = await captureCli(["check", fixtures.passwordEnvelope, "--public-key", fixtures.trustedKeyFile, "--password", "wrong-password", "--json"]);
    assert.equal(wrongPassword.exitCode, 1);
    assert.match(wrongPassword.stderr, /密码错误|认证失败|校验/);

    const correctPassword = await captureCli(["check", fixtures.passwordEnvelope, "--public-key", fixtures.trustedKeyFile, "--password", "secret-pass", "--json"]);
    assert.equal(correctPassword.exitCode, 0);
    assert.equal(JSON.parse(correctPassword.stdout).manifest.trusted, true);

    const wrongPrivateKey = await captureCli(["check", fixtures.keyEnvelope, "--public-key", fixtures.trustedKeyFile, "--private-key", fixtures.wrongPrivateKeyFile, "--json"]);
    assert.equal(wrongPrivateKey.exitCode, 1);
    assert.match(wrongPrivateKey.stderr, /解密失败|私钥/);

    const correctPrivateKey = await captureCli(["check", fixtures.keyEnvelope, "--public-key", fixtures.trustedKeyFile, "--private-key", fixtures.privateKeyFile, "--json"]);
    assert.equal(correctPrivateKey.exitCode, 0);
    assert.equal(JSON.parse(correctPrivateKey.stdout).manifest.trusted, true);
  });

  it("拒绝 Zip Slip 条目与不安全输出路径", async () => {
    assert.throws(() => safeOutputPath(root, "../escape.txt"), /不安全/);
    assert.throws(() => safeOutputPath(root, "/etc/passwd"), /不安全/);
    assert.throws(() => safeOutputPath(root, "a/../../escape.txt"), /不安全/);
    assert.throws(() => safeOutputPath(root, "a\\..\\escape.txt"), /不安全/);
    assert.equal(safeOutputPath(root, "upload/config.json"), path.join(root, "upload", "config.json"));

    const outputDir = path.join(root, "zip-slip-out");
    const result = await captureCli(["extract", fixtures.unsafeZip, "--output", outputDir, "--public-key", fixtures.trustedKeyFile, "--json"]);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /不安全的ZIP条目路径|ZIP|备份文件格式无效/);
    assert.equal(fs.existsSync(path.join(root, "escape.txt")), false);
    assert.equal(fs.existsSync(path.join(outputDir, "..", "escape.txt")), false);
  });

  it("拒绝输出目录内已有的目录符号链接且不写入外部目录", async () => {
    const outputDir = path.join(root, "symlink-dir-out");
    const outsideDir = path.join(root, "symlink-dir-outside");
    await fs.promises.mkdir(outputDir, { recursive: true });
    await fs.promises.mkdir(outsideDir, { recursive: true });
    await fs.promises.symlink(outsideDir, path.join(outputDir, "upload"), "dir");
    try {
      const result = await captureCli(["extract", fixtures.plainEnvelope, "--public-key", fixtures.trustedKeyFile, "--output", outputDir, "--force", "--json"]);
      assert.equal(result.exitCode, 1);
      assert.match(result.stderr, /符号链接/);
      assert.equal(fs.existsSync(path.join(outsideDir, "config.json")), false);
      assert.equal(fs.existsSync(path.join(outputDir, "database.sqlite")), false);
    } finally {
      await fs.promises.rm(outputDir, { recursive: true, force: true });
      await fs.promises.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("拒绝输出目录内已有的文件符号链接且不改写外部文件", async () => {
    const outputDir = path.join(root, "symlink-file-out");
    const outsideFile = path.join(root, "symlink-file-outside.txt");
    await fs.promises.mkdir(outputDir, { recursive: true });
    await fs.promises.writeFile(outsideFile, "outside-original");
    await fs.promises.symlink(outsideFile, path.join(outputDir, "database.sqlite"));
    try {
      const result = await captureCli(["extract", fixtures.plainEnvelope, "--public-key", fixtures.trustedKeyFile, "--output", outputDir, "--force", "--json"]);
      assert.equal(result.exitCode, 1);
      assert.match(result.stderr, /符号链接/);
      assert.equal(await fs.promises.readFile(outsideFile, "utf8"), "outside-original");
      assert.equal((await fs.promises.lstat(path.join(outputDir, "database.sqlite"))).isSymbolicLink(), true);
    } finally {
      await fs.promises.rm(outputDir, { recursive: true, force: true });
      await fs.promises.rm(outsideFile, { force: true });
    }
  });

  it("--force 仅覆盖允许的普通文件并保留其他文件", async () => {
    const outputDir = path.join(root, "force-out");
    await fs.promises.mkdir(outputDir, { recursive: true });
    await fs.promises.writeFile(path.join(outputDir, "database.sqlite"), "old-database");
    await fs.promises.writeFile(path.join(outputDir, "keep.txt"), "keep-me");
    try {
      const withoutForce = await captureCli(["extract", fixtures.plainEnvelope, "--public-key", fixtures.trustedKeyFile, "--output", outputDir, "--json"]);
      assert.equal(withoutForce.exitCode, 1);
      assert.match(withoutForce.stderr, /输出目录非空|目标文件已存在/);
      assert.equal(await fs.promises.readFile(path.join(outputDir, "database.sqlite"), "utf8"), "old-database");

      const withForce = await captureCli(["extract", fixtures.plainEnvelope, "--public-key", fixtures.trustedKeyFile, "--output", outputDir, "--force", "--json"]);
      assert.equal(withForce.exitCode, 0);
      assert.equal(withForce.stderr, "");
      const report = JSON.parse(withForce.stdout);
      assert.equal(report.format, "envelope");
      assert.equal(report.trusted, true);
      assert.equal(report.manifest.signatureStatus, "valid");
      assert.equal(report.manifest.trusted, true);
      assert.deepEqual(
        report.extracted.map((item: any) => item.name),
        ["database.sqlite", "upload/config.json", "upload/nested/note.txt", "manifest.json"]
      );
      assert.equal(await fs.promises.readFile(path.join(outputDir, "database.sqlite"), "utf8"), fixtures.dumpContent);
      assert.equal(await fs.promises.readFile(path.join(outputDir, "upload", "config.json"), "utf8"), '{"env":"prod"}');
      assert.equal(await fs.promises.readFile(path.join(outputDir, "keep.txt"), "utf8"), "keep-me");
    } finally {
      await fs.promises.rm(outputDir, { recursive: true, force: true });
    }
  });

  it("--force 拒绝覆盖已存在的目录目标", async () => {
    const outputDir = path.join(root, "force-dir-target-out");
    await fs.promises.mkdir(path.join(outputDir, "database.sqlite"), { recursive: true });
    try {
      const result = await captureCli(["extract", fixtures.plainEnvelope, "--public-key", fixtures.trustedKeyFile, "--output", outputDir, "--force", "--json"]);
      assert.equal(result.exitCode, 1);
      assert.match(result.stderr, /不是普通文件/);
      assert.equal((await fs.promises.lstat(path.join(outputDir, "database.sqlite"))).isDirectory(), true);
    } finally {
      await fs.promises.rm(outputDir, { recursive: true, force: true });
    }
  });

  it("旧格式正确识别并提示无外层签名", async () => {
    const jsonResult = await captureCli(["verify", fixtures.legacyZip, "--public-key", fixtures.trustedKeyFile, "--json"]);
    assert.equal(jsonResult.exitCode, 0);
    const report = JSON.parse(jsonResult.stdout);
    assert.equal(report.format, "legacy");
    assert.equal(report.legacy, true);
    assert.equal(report.outerSignatureVerified, false);
    assert.match(report.warning, /无外层签名/);
    assert.equal(report.manifest.trusted, true);

    const textResult = await captureCli(["verify", fixtures.legacyZip, "--public-key", fixtures.trustedKeyFile]);
    assert.equal(textResult.exitCode, 0);
    assert.match(textResult.stdout, /旧格式/);
    assert.match(textResult.stdout, /无外层签名/);
  });

  it("解压过程中输出父目录被并发替换为符号链接时不会写入外部目录", async () => {
    const realArchive = await import("./archive.js");
    const outputDir = path.join(root, "race-out");
    const outsideDir = path.join(root, "race-outside");
    await fs.promises.mkdir(outputDir, { recursive: true });
    await fs.promises.mkdir(outsideDir, { recursive: true });
    let swapped = false;
    try {
      const mocked = await esmock("./backup-cli.js", {
        "./archive.js": {
          ...realArchive,
          extractBackupZipEntryToFile: async (...args: any[]) => {
            const entryName = String(args[1]);
            if (!swapped && entryName === "upload/nested/note.txt") {
              swapped = true;
              const uploadPath = path.join(outputDir, "upload");
              await fs.promises.rename(uploadPath, path.join(outputDir, "upload-original"));
              await fs.promises.symlink(outsideDir, uploadPath, "dir");
            }
            return await (realArchive.extractBackupZipEntryToFile as any)(...args);
          },
        },
      });
      const stdout: string[] = [];
      const stderr: string[] = [];
      const exitCode = await mocked.runCli(["extract", fixtures.plainEnvelope, "--public-key", fixtures.trustedKeyFile, "--output", outputDir, "--force", "--json"], {
        stdout: line => stdout.push(line),
        stderr: line => stderr.push(line),
      });
      assert.equal(exitCode, 0, stderr.join("\n"));
      assert.equal(swapped, true);
      assert.deepEqual(await fs.promises.readdir(outsideDir), []);
      assert.equal(await fs.promises.readFile(path.join(outputDir, "upload-original", "nested", "note.txt"), "utf8"), "nested-note");
    } finally {
      await fs.promises.rm(outputDir, { recursive: true, force: true });
      await fs.promises.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("无需 --force 可解压到空目录并清理临时文件", async () => {
    const outputDir = path.join(root, "fresh-output", "nested");
    try {
      const result = await captureCli(["extract", fixtures.plainEnvelope, "--public-key", fixtures.trustedKeyFile, "--output", outputDir, "--json"]);
      assert.equal(result.exitCode, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.extracted.length, 4);
      assert.equal(await fs.promises.readFile(path.join(outputDir, "database.sqlite"), "utf8"), fixtures.dumpContent);
      assert.equal(await fs.promises.readFile(path.join(outputDir, "upload", "config.json"), "utf8"), '{"env":"prod"}');
      const uploadEntries = await fs.promises.readdir(path.join(outputDir, "upload"), { recursive: true });
      assert.equal(
        uploadEntries.some(name => String(name).includes(".certd-extract-")),
        false
      );
      assert.equal(
        (await fs.promises.readdir(outputDir)).some(name => name.includes(".certd-extract-")),
        false
      );
    } finally {
      await fs.promises.rm(path.join(root, "fresh-output"), { recursive: true, force: true });
    }
  });

  it("拒绝输出路径本身或其父目录为符号链接", async () => {
    const realParent = path.join(root, "real-parent");
    const linkParent = path.join(root, "link-parent");
    const targetOutput = path.join(realParent, "output");
    await fs.promises.mkdir(realParent, { recursive: true });
    await fs.promises.symlink(realParent, linkParent, "dir");
    try {
      const result = await captureCli(["extract", fixtures.plainEnvelope, "--public-key", fixtures.trustedKeyFile, "--output", path.join(linkParent, "output"), "--json"]);
      assert.equal(result.exitCode, 1);
      assert.match(result.stderr, /符号链接/);
      assert.equal(fs.existsSync(targetOutput), false);

      const directLink = path.join(root, "direct-output-link");
      await fs.promises.symlink(realParent, directLink, "dir");
      const directResult = await captureCli(["extract", fixtures.plainEnvelope, "--public-key", fixtures.trustedKeyFile, "--output", directLink, "--json"]);
      assert.equal(directResult.exitCode, 1);
      assert.match(directResult.stderr, /符号链接/);
    } finally {
      await fs.promises.rm(realParent, { recursive: true, force: true });
      await fs.promises.rm(linkParent, { force: true });
      await fs.promises.rm(path.join(root, "direct-output-link"), { force: true });
    }
  });

  it("打开输出根目录期间父目录被替换为符号链接时不会切换到外部目录", async () => {
    const baseDir = path.join(root, "root-toctou");
    const parentDir = path.join(baseDir, "race-parent");
    const originalParentDir = path.join(baseDir, "race-parent-original");
    const outsideParentDir = path.join(baseDir, "outside-parent");
    const outputDir = path.join(parentDir, "output");
    const outsideOutputDir = path.join(outsideParentDir, "output");
    await fs.promises.mkdir(outputDir, { recursive: true });
    await fs.promises.mkdir(outsideOutputDir, { recursive: true });
    const originalOpen = fs.promises.open;
    let swapped = false;
    try {
      (fs.promises as any).open = async (target: any, ...args: any[]) => {
        if (!swapped && String(target).endsWith(`${path.sep}output`)) {
          swapped = true;
          await fs.promises.rename(parentDir, originalParentDir);
          await fs.promises.symlink(outsideParentDir, parentDir, "dir");
        }
        return await originalOpen(target, ...args);
      };
      const result = await captureCli(["extract", fixtures.plainEnvelope, "--public-key", fixtures.trustedKeyFile, "--output", outputDir, "--json"]);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(swapped, true);
      assert.deepEqual(await fs.promises.readdir(outsideOutputDir), []);
      assert.equal(await fs.promises.readFile(path.join(originalParentDir, "output", "database.sqlite"), "utf8"), fixtures.dumpContent);
      assert.equal(await fs.promises.readFile(path.join(originalParentDir, "output", "upload", "config.json"), "utf8"), '{"env":"prod"}');
    } finally {
      (fs.promises as any).open = originalOpen;
      await fs.promises.rm(baseDir, { recursive: true, force: true });
    }
  });
});
