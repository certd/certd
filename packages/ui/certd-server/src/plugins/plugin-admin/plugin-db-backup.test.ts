import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import esmock from "esmock";
import JSZip from "jszip";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { createBackupManifestSignature, createBackupSigningKey, decryptBackupArchive, generateBackupRsaKeyPair, loadBackupPrivateKey, verifyBackupZip } from "../../modules/db/backup/index.js";
import { AbstractTaskPlugin, pluginRegistry } from "@certd/pipeline";

describe("DBBackupPlugin", () => {
  let originalRegistration: any;
  let workDir: string;

  beforeEach(async () => {
    originalRegistration = pluginRegistry.getStorage().DBBackupPlugin;
    workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-plugin-test-"));
  });

  afterEach(async () => {
    if (originalRegistration) {
      pluginRegistry.register("DBBackupPlugin", originalRegistration);
    } else {
      pluginRegistry.unRegister("DBBackupPlugin");
    }
    if (workDir) {
      await fs.promises.rm(workDir, { recursive: true, force: true });
    }
  });

  async function loadPlugin(opts: {
    dbConfig?: any;
    dumpError?: Error;
    summary?: any;
  } = {}) {
    const sshCalls: any[] = [];
    const dumpCalls: any[] = [];
    const summaryCalls: any[] = [];
    const logMessages: string[] = [];
    const defaultSummary = {
      database_version: "8.4.13",
      admin_mode: "enterprise",
      user_count: 3,
      user_enabled_count: 2,
      project_count: 2,
      project_enabled_count: 1,
      pipeline_count: 3,
      pipeline_enabled_count: 2,
      last_pipeline_success_time: "2026-12-19T02:00:00.000Z",
      cert_count: 4,
      cert_active_count: 2,
      cert_inactive_count: 1,
      cert_revoked_count: 1,
      cert_expiring_30d_count: 1,
      ...(opts.summary || {}),
    };
    const logger = {
      info(...args: any[]) {
        logMessages.push(args.map(item => String(item)).join(" "));
      },
      warn(...args: any[]) {
        logMessages.push(args.map(item => String(item)).join(" "));
      },
      error(...args: any[]) {
        logMessages.push(args.map(item => String(item)).join(" "));
      },
      addSecret() {},
    };
    class MockSshClient {
      async uploadFiles() {}
      async exec(options: any) {
        sshCalls.push(options);
      }
    }
    const loaded = await esmock("./plugin-db-backup.js", {
      "@certd/plugin-plus": { AbstractPlusTaskPlugin: AbstractTaskPlugin },
      "../plugin-lib/ssh/index.js": { SshClient: MockSshClient },
      "../../modules/db/backup/index.js": {
        createDatabaseDump: async (dumpOpts: any) => {
          dumpCalls.push(dumpOpts);
          if (opts.dumpError) {
            throw opts.dumpError;
          }
          await fs.promises.writeFile(dumpOpts.outputPath, `dump-${dumpOpts.config.type}`);
        },
        collectDatabaseSummary: async (summaryOpts: any) => {
          summaryCalls.push(summaryOpts);
          return defaultSummary;
        },
      },
    });
    const plugin = new loaded.DBBackupPlugin();
    plugin.checkAdmin = () => {};
    plugin.getAccess = async () => ({ windows: false });
    const dbConfig = opts.dbConfig || { type: "sqlite", database: path.join(workDir, "db.sqlite") };
    const signingKey = createBackupSigningKey();
    plugin.ctx = {
      logger,
      serviceGetter: {
        get: async (name: string) => {
          if (name === "dbBackupConfig") {
            return dbConfig;
          }
          if (name === "dbBackupSigner") {
            return { signManifest: async (manifest: any) => createBackupManifestSignature(manifest, signingKey) };
          }
          throw new Error(`unexpected service: ${name}`);
        },
      },
    } as any;
    plugin.logger = logger as any;
    return { plugin, sshCalls, dumpCalls, summaryCalls, defaultSummary, logger, logMessages };
  }

  async function loadRealBackupPlugin(dbConfig: any) {
    const loaded = await esmock("./plugin-db-backup.js", {
      "@certd/plugin-plus": { AbstractPlusTaskPlugin: AbstractTaskPlugin },
      "../plugin-lib/ssh/index.js": { SshClient: class {} },
    });
    const plugin = new loaded.DBBackupPlugin();
    plugin.checkAdmin = () => {};
    plugin.getAccess = async () => ({ windows: false });
    const logger = { info() {}, warn() {}, error() {}, addSecret() {} };
    const signingKey = createBackupSigningKey();
    plugin.ctx = {
      logger,
      serviceGetter: {
        async get(name: string) {
          if (name === "dbBackupConfig") {
            return dbConfig;
          }
          if (name === "dbBackupSigner") {
            return { signManifest: async (manifest: any) => createBackupManifestSignature(manifest, signingKey) };
          }
          throw new Error(`unexpected service: ${name}`);
        },
      },
    } as any;
    plugin.logger = logger as any;
    return plugin;
  }

  function configureLocalBackup(plugin: any) {
    Object.assign(plugin, {
      backupMode: "local",
      backupDir: path.join(workDir, "out"),
      filePrefix: "Certd_db_backup",
      withUpload: false,
      retainDays: 0,
    });
  }

  it("quotes remote directory and filename prefix as literal shell arguments", async () => {
    const { plugin, sshCalls, logger } = await loadPlugin();
    Object.assign(plugin, {
      backupDir: "/srv/backup with ' quote; touch /tmp/should-not-run",
      filePrefix: "db' ; touch /tmp/also-no",
      retainDays: 20,
      sshAccessId: 1,
    });
    Object.defineProperty(plugin, "logger", { value: logger, writable: true, configurable: true });

    await (plugin as any).sshBackup("local.zip", plugin.backupDir, `${plugin.backupDir}/file.zip`);

    const script = sshCalls[0].script.join("\n");
    assert.ok(script.includes("cd -- '/srv/backup with '\\'' quote; touch /tmp/should-not-run'"));
    assert.ok(script.includes("-name 'db'\\'' ; touch /tmp/also-no_pipeline_*.zip'"));
  });

  it("rejects path-like filename prefixes before creating temporary files", async () => {
    const { plugin } = await loadPlugin();
    Object.assign(plugin, { filePrefix: "../../outside", retainDays: 0, backupMode: "local" });

    await assert.rejects(() => plugin.execute(), /备份文件前缀格式无效/);
  });

  it("rejects non-integer retention days", async () => {
    const { plugin } = await loadPlugin();
    Object.assign(plugin, { filePrefix: "Certd_db_backup", retainDays: "1; touch /tmp/no", backupMode: "ssh" });

    await assert.rejects(() => plugin.execute(), /保留天数必须是非负整数/);
  });

  it("rejects invalid maxBackupCount", async () => {
    const { plugin } = await loadPlugin();
    Object.assign(plugin, { filePrefix: "Certd_db_backup", retainDays: 0, maxBackupCount: "2; touch /tmp/no", backupMode: "local" });

    await assert.rejects(() => plugin.execute(), /最多保留备份数量必须是非负整数/);
  });

  it("自动按当前数据库类型生成未加密zip备份并保存本地备份", async () => {
    const { plugin, dumpCalls, summaryCalls, defaultSummary } = await loadPlugin({
      dbConfig: {
        type: "mysql",
        host: "127.0.0.1",
        port: 3306,
        username: "root",
        password: "secret",
        database: "certd",
      },
    });
    configureLocalBackup(plugin);
    await plugin.execute();

    assert.equal(dumpCalls.length, 1);
    assert.equal(dumpCalls[0].config.type, "mysql");
    assert.match(dumpCalls[0].outputPath, /Certd_db_backup_pipeline_\d{8}_\d{6}_\d{3}_[A-Za-z0-9]{8}_v\d+\.\d+\.\d+_MySQL\.sql$/);
    assert.equal(summaryCalls.length, 1);
    assert.equal(summaryCalls[0].config.type, "mysql");
    assert.equal(summaryCalls[0].dumpPath, dumpCalls[0].outputPath);
    const files = await fs.promises.readdir(plugin.backupDir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^Certd_db_backup_pipeline_\d{8}_\d{6}_\d{3}_[A-Za-z0-9]{8}_v\d+\.\d+\.\d+_MySQL\.zip$/);
    const zip = await JSZip.loadAsync(await fs.promises.readFile(path.join(plugin.backupDir, files[0])));
    const entries = Object.keys(zip.files).filter(name => !zip.files[name].dir);
    assert.equal(entries.length, 2);
    assert.ok(entries.includes("manifest.json"));
    assert.ok(entries.some(name => /^Certd_db_backup_pipeline_\d{8}_\d{6}_\d{3}_[A-Za-z0-9]{8}_v\d+\.\d+\.\d+_MySQL\.sql$/.test(name)));
    const manifest = JSON.parse(await zip.files["manifest.json"].async("string"));
    assert.deepEqual(manifest.database_summary, defaultSummary);
    assert.equal(manifest.certd_version, JSON.parse(await fs.promises.readFile(path.resolve(process.cwd(), "package.json"), "utf8")).version);
  });

  it("支持 PostgreSQL 与 SQLite 统一 ZIP 备份文件", async () => {
    const pg = await loadPlugin({
      dbConfig: {
        type: "postgres",
        host: "127.0.0.1",
        port: 5432,
        username: "postgres",
        password: "secret",
        database: "certd",
      },
    });
    configureLocalBackup(pg.plugin);
    await pg.plugin.execute();
    const pgFiles = await fs.promises.readdir(pg.plugin.backupDir);
    assert.match(pgFiles[0], /^Certd_db_backup_pipeline_\d{8}_\d{6}_\d{3}_[A-Za-z0-9]{8}_v\d+\.\d+\.\d+_PostgreSQL\.zip$/);
    const pgZip = await JSZip.loadAsync(await fs.promises.readFile(path.join(pg.plugin.backupDir, pgFiles[0])));
    const pgEntries = Object.keys(pgZip.files).filter(name => !pgZip.files[name].dir);
    assert.equal(pgEntries.length, 2);
    assert.ok(pgEntries.includes("manifest.json"));
    assert.ok(pgEntries.some(name => /^Certd_db_backup_pipeline_\d{8}_\d{6}_\d{3}_[A-Za-z0-9]{8}_v\d+\.\d+\.\d+_PostgreSQL\.sql$/.test(name)));

    await fs.promises.rm(pg.plugin.backupDir, { recursive: true, force: true });
    const sqlite = await loadPlugin();
    configureLocalBackup(sqlite.plugin);
    await sqlite.plugin.execute();
    const sqliteFiles = await fs.promises.readdir(sqlite.plugin.backupDir);
    assert.match(sqliteFiles[0], /^Certd_db_backup_pipeline_\d{8}_\d{6}_\d{3}_[A-Za-z0-9]{8}_v\d+\.\d+\.\d+_SQLite\.zip$/);
    const sqliteZip = await JSZip.loadAsync(await fs.promises.readFile(path.join(sqlite.plugin.backupDir, sqliteFiles[0])));
    const sqliteEntries = Object.keys(sqliteZip.files).filter(name => !sqliteZip.files[name].dir);
    assert.equal(sqliteEntries.length, 2);
    assert.ok(sqliteEntries.includes("manifest.json"));
    assert.ok(sqliteEntries.some(name => /^Certd_db_backup_pipeline_\d{8}_\d{6}_\d{3}_[A-Za-z0-9]{8}_v\d+\.\d+\.\d+_SQLite\.sqlite$/.test(name)));
  });

  it("设置ZIP密码后只保存WinZip AES-256加密的 zip 文件并可输入密码验证", async () => {
    const { plugin, defaultSummary } = await loadPlugin({
      dbConfig: { type: "postgres", database: "certd" },
    });
    const password = "zip-pass:中文!";
    configureLocalBackup(plugin);
    plugin.backupPassword = password;
    await plugin.execute();

    const files = await fs.promises.readdir(plugin.backupDir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^Certd_db_backup_pipeline_\d{8}_\d{6}_\d{3}_[A-Za-z0-9]{8}_v\d+\.\d+\.\d+_PostgreSQL-encrypt\.zip$/);
    const zipPath = path.join(plugin.backupDir, files[0]);
    const manifest = await verifyBackupZip(zipPath, { password });
    assert.equal(manifest.database_type, "postgres");
    assert.deepEqual(manifest.database_summary, defaultSummary);
    await assert.rejects(() => verifyBackupZip(zipPath, { password: "wrong-password" }), /密码错误|认证失败/);
  });

  it("设置RSA公钥后只保存 -encrypt.zip.enc 文件并可用私钥解密", async () => {
    const { plugin, defaultSummary } = await loadPlugin({
      dbConfig: { type: "mysql", database: "certd" },
    });
    const keyPair = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    configureLocalBackup(plugin);
    plugin.backupKey = keyPair.publicKey;
    await plugin.execute();

    const files = await fs.promises.readdir(plugin.backupDir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^Certd_db_backup_pipeline_\d{8}_\d{6}_\d{3}_[A-Za-z0-9]{8}_v\d+\.\d+\.\d+_MySQL-encrypt\.zip\.enc$/);
    const encPath = path.join(plugin.backupDir, files[0]);
    const decPath = path.join(workDir, "decrypted.zip");
    await decryptBackupArchive({ inputPath: encPath, outputPath: decPath, privateKey: keyPair.privateKey });
    const zip = await JSZip.loadAsync(await fs.promises.readFile(decPath), { checkCRC32: true });
    const entries = Object.keys(zip.files).filter(name => !zip.files[name].dir);
    assert.equal(entries.length, 2);
    assert.ok(entries.includes("manifest.json"));
    const manifest = JSON.parse(await zip.files["manifest.json"].async("string"));
    assert.deepEqual(manifest.database_summary, defaultSummary);
    assert.equal(manifest.certd_version, JSON.parse(await fs.promises.readFile(path.resolve(process.cwd(), "package.json"), "utf8")).version);
  });

  it("同时填写ZIP密码和RSA公钥时优先使用RSA公钥加密", async () => {
    const { plugin, defaultSummary } = await loadPlugin({
      dbConfig: { type: "sqlite", database: path.join(workDir, "db.sqlite") },
    });
    const keyPair = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    configureLocalBackup(plugin);
    plugin.backupPassword = "password";
    plugin.backupKey = keyPair.publicKey;
    await plugin.execute();

    const files = await fs.promises.readdir(plugin.backupDir);
    assert.equal(files.length, 1);
    assert.match(files[0], /-encrypt\.zip\.enc$/);
    const decPath = path.join(workDir, "priority-key-decrypted.zip");
    await decryptBackupArchive({ inputPath: path.join(plugin.backupDir, files[0]), outputPath: decPath, privateKey: keyPair.privateKey });
    const manifest = await verifyBackupZip(decPath);
    assert.deepEqual(manifest.database_summary, defaultSummary);
  });

  it("同时填写ZIP密码和RSA公钥但公钥无效时降级为ZIP密码加密", async () => {
    const { plugin, logMessages } = await loadPlugin();
    configureLocalBackup(plugin);
    plugin.backupPassword = "fallback-password";
    plugin.backupKey = "not-a-valid-public-key";
    await plugin.execute();

    const files = await fs.promises.readdir(plugin.backupDir);
    assert.equal(files.length, 1);
    assert.match(files[0], /-encrypt\.zip$/);
    const zipPath = path.join(plugin.backupDir, files[0]);
    const manifest = await verifyBackupZip(zipPath, { password: "fallback-password" });
    assert.equal(manifest.database_type, "sqlite");
    await assert.rejects(() => verifyBackupZip(zipPath), /请提供ZIP密码/);
    assert.ok(logMessages.some(item => item.includes("降级使用ZIP密码加密")));
  });

  it("只填写无效RSA公钥时备份失败", async () => {
    const { plugin } = await loadPlugin();
    configureLocalBackup(plugin);
    plugin.backupKey = "not-a-valid-public-key";
    await assert.rejects(() => plugin.execute());
    assert.equal(fs.existsSync(plugin.backupDir), false);
  });

  it("支持生成无口令/口令保护的RSA密钥并校验公私钥匹配，服务器不保存或记录私钥", async () => {
    const { plugin, logMessages } = await loadPlugin();
    const plain = await generateBackupRsaKeyPair(2048);
    assert.match(plain.publicKey, /-----BEGIN PUBLIC KEY-----/);
    assert.match(plain.privateKey, /-----BEGIN PRIVATE KEY-----/);
    assert.match(plain.privateKey, /-----BEGIN RSA PRIVATE KEY-----|-----BEGIN PRIVATE KEY-----/);
    assert.ok(loadBackupPrivateKey(plain.privateKey));

    const protectedPair = await generateBackupRsaKeyPair(2048, "key-pass-123");
    assert.match(protectedPair.privateKey, /-----BEGIN ENCRYPTED PRIVATE KEY-----/);
    assert.throws(() => loadBackupPrivateKey(protectedPair.privateKey, "wrong-pass"), /私钥格式无效/);
    assert.ok(loadBackupPrivateKey(protectedPair.privateKey, "key-pass-123"));

    const matched = await plugin.onVerifyKeyPair({ publicKey: plain.publicKey, privateKey: plain.privateKey });
    assert.equal(matched.matched, true);
    const matchedProtected = await plugin.onVerifyKeyPair({
      publicKey: protectedPair.publicKey,
      privateKey: protectedPair.privateKey,
      passphrase: "key-pass-123",
    });
    assert.equal(matchedProtected.matched, true);
    plugin.backupKey = plain.publicKey;
    const matchedFromField = await plugin.onVerifyKeyPair({ privateKey: plain.privateKey });
    assert.equal(matchedFromField.matched, true);
    const notMatched = await plugin.onVerifyKeyPair({ publicKey: plain.publicKey, privateKey: protectedPair.privateKey, passphrase: "key-pass-123" });
    assert.equal(notMatched.matched, false);
    await assert.rejects(
      () => plugin.onVerifyKeyPair({ publicKey: plain.publicKey, privateKey: protectedPair.privateKey, passphrase: "wrong-pass" }),
      /私钥格式无效/
    );

    const serialized = JSON.stringify(Object.values(plugin as any).filter(value => typeof value === "string"));
    assert.equal(serialized.includes("PRIVATE KEY"), false);
    assert.equal(logMessages.join("\n").includes("PRIVATE KEY"), false);

    plugin.checkAdmin = AbstractTaskPlugin.prototype.checkAdmin;
    plugin.ctx.user = { role: "user", id: 2 };
    await assert.rejects(() => plugin.onVerifyKeyPair({ publicKey: plain.publicKey, privateKey: plain.privateKey }), /管理员/);
  });

  it("备份命令失败时向上抛出错误并清理临时目录", async () => {
    const { plugin, dumpCalls } = await loadPlugin({
      dbConfig: { type: "postgres", database: "certd" },
      dumpError: new Error("pg_dump 执行失败"),
    });
    configureLocalBackup(plugin);
    await assert.rejects(() => plugin.execute(), /pg_dump 执行失败/);
    assert.equal(dumpCalls.length, 1);
    assert.equal(fs.existsSync(dumpCalls[0].tempDir), false);
    assert.equal(fs.existsSync(plugin.backupDir), false);
  });

  it("SQLite数据库备份失败时流水线插件必须抛出错误而不是返回成功", async () => {
    const missingDb = path.join(workDir, "missing.sqlite");
    const plugin = await loadRealBackupPlugin({ type: "sqlite", database: missingDb });
    configureLocalBackup(plugin);
    await assert.rejects(() => plugin.execute(), /SQLite数据库文件不存在/);
    assert.equal(fs.existsSync(plugin.backupDir), false);
  });

  it("无法获取数据库配置时失败而不是返回成功", async () => {
    const { plugin } = await loadPlugin();
    delete (plugin.ctx as any).serviceGetter;
    configureLocalBackup(plugin);
    await assert.rejects(() => plugin.execute(), /无法获取当前数据库配置/);
  });

  it("本地过期清理只删除当前前缀的流水线来源备份", async () => {
    const { plugin } = await loadPlugin();
    configureLocalBackup(plugin);
    plugin.retainDays = 20;
    const outDir = plugin.backupDir;
    await fs.promises.mkdir(outDir, { recursive: true });
    const oldDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const oldBackup = path.join(outDir, "Certd_db_backup_pipeline_20200101_v1.0.0_SQLite.zip");
    const oldEncBackup = path.join(outDir, "Certd_db_backup_pipeline_20200101_v1.0.0_MySQL.zip.enc");
    const oldManual = path.join(outDir, "Certd_db_backup_manual_20200101_v1.0.0_SQLite.zip");
    const oldPreRestore = path.join(outDir, "Certd_db_backup_prerestore_20200101_v1.0.0_SQLite.zip");
    const oldOther = path.join(outDir, "unrelated.txt");
    for (const file of [oldBackup, oldEncBackup, oldManual, oldPreRestore, oldOther]) {
      await fs.promises.writeFile(file, "old");
      await fs.promises.utimes(file, oldDate, oldDate);
    }

    const version = JSON.parse(await fs.promises.readFile(path.resolve(process.cwd(), "package.json"), "utf8")).version;
    const source = path.join(workDir, "new.zip");
    await fs.promises.writeFile(source, "new");
    const newBackup = path.join(outDir, `Certd_db_backup_pipeline_20261219_v${version}_PostgreSQL.zip`);
    await (plugin as any).localBackup(source, outDir, newBackup);

    assert.equal(fs.existsSync(oldBackup), false);
    assert.equal(fs.existsSync(oldEncBackup), false);
    assert.equal(fs.existsSync(oldManual), true, "手动备份不应被流水线清理");
    assert.equal(fs.existsSync(oldPreRestore), true, "恢复前备份不应被流水线清理");
    assert.equal(fs.existsSync(oldOther), true);
    assert.equal(fs.existsSync(newBackup), true);
  });

  it("最多保留备份数量只清理最旧的流水线来源备份", async () => {
    const { plugin } = await loadPlugin();
    configureLocalBackup(plugin);
    plugin.retainDays = 0;
    plugin.maxBackupCount = 2;
    const outDir = plugin.backupDir;
    await fs.promises.mkdir(outDir, { recursive: true });
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const old1 = path.join(outDir, "Certd_db_backup_pipeline_20200101_old1_v1.0.0_SQLite.zip");
    const old2 = path.join(outDir, "Certd_db_backup_pipeline_20200102_old2_v1.0.0_SQLite.zip");
    const old3 = path.join(outDir, "Certd_db_backup_pipeline_20200103_old3_v1.0.0_SQLite.zip");
    const manual = path.join(outDir, "Certd_db_backup_manual_20200101_manual_v1.0.0_SQLite.zip");
    const prerestore = path.join(outDir, "Certd_db_backup_prerestore_20200101_pre_v1.0.0_SQLite.zip");
    const pipelineFiles = [
      [old1, now - 3 * day],
      [old2, now - 2 * day],
      [old3, now - 1 * day],
      [manual, now - 4 * day],
      [prerestore, now - 5 * day],
    ] as const;
    for (const [file, time] of pipelineFiles) {
      await fs.promises.writeFile(file, "old");
      await fs.promises.utimes(file, new Date(time), new Date(time));
    }
    const source = path.join(workDir, "new.zip");
    await fs.promises.writeFile(source, "new");
    const version = JSON.parse(await fs.promises.readFile(path.resolve(process.cwd(), "package.json"), "utf8")).version;
    const newBackup = path.join(outDir, `Certd_db_backup_pipeline_20261219_new_v${version}_SQLite.zip`);
    await (plugin as any).localBackup(source, outDir, newBackup);

    assert.equal(fs.existsSync(old1), false, "最旧的流水线备份应被删除");
    assert.equal(fs.existsSync(old2), false, "超过数量的流水线备份应被删除");
    assert.equal(fs.existsSync(old3), true, "应保留最新的流水线备份");
    assert.equal(fs.existsSync(newBackup), true);
    assert.equal(fs.existsSync(manual), true, "手动备份不受数量限制清理影响");
    assert.equal(fs.existsSync(prerestore), true, "恢复前备份不受数量限制清理影响");
  });

  let hasSqlite3 = false;
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    hasSqlite3 = true;
  } catch (e) {
    hasSqlite3 = false;
  }
  const sqliteIt = hasSqlite3 ? it : it.skip;
  sqliteIt("真实SQLite数据库端到端备份：摘要提取、归档与本地后处理可恢复", async () => {
    const dbPath = path.join(workDir, "real.sqlite");
    const now = Date.now();
    const sql = `
CREATE TABLE sys_settings(id INTEGER PRIMARY KEY, key TEXT, setting TEXT);
CREATE TABLE sys_user(id INTEGER PRIMARY KEY, status INTEGER);
CREATE TABLE cd_project(id INTEGER PRIMARY KEY, disabled INTEGER);
CREATE TABLE pi_pipeline(id INTEGER PRIMARY KEY, disabled INTEGER);
CREATE TABLE pi_history(id INTEGER PRIMARY KEY, status TEXT, end_time TEXT);
CREATE TABLE cd_cert_info(id INTEGER PRIMARY KEY, status TEXT, expires_time INTEGER);
CREATE TABLE e2e_sample(id INTEGER PRIMARY KEY, val TEXT);
INSERT INTO sys_settings VALUES (1, 'sys.public', '{"adminMode":"enterprise"}');
INSERT INTO sys_user VALUES (1, 1), (2, 1), (3, 0);
INSERT INTO cd_project VALUES (1, 0), (2, 1);
INSERT INTO pi_pipeline VALUES (1, 0), (2, 0), (3, 1);
INSERT INTO pi_history VALUES (1, 'success', '2026-12-19 10:00:00.000'), (2, 'error', '2026-12-19 11:00:00.000');
INSERT INTO cd_cert_info VALUES (1, 'active', ${now + 10 * 86400000}), (2, 'active', ${now + 60 * 86400000}), (3, 'inactive', ${now + 10 * 86400000}), (4, 'revoked', ${now + 10 * 86400000});
INSERT INTO e2e_sample VALUES (1, 'restore-ok');
`;
    execFileSync("sqlite3", [dbPath, sql]);
    const plugin = await loadRealBackupPlugin({ type: "sqlite", database: dbPath });
    configureLocalBackup(plugin);
    plugin.withUpload = false;
    const originalCommit = process.env.CERTD_GIT_COMMIT;
    const testCommit = "0123456789abcdef0123456789abcdef01234567";
    process.env.CERTD_GIT_COMMIT = testCommit;
    try {
      await plugin.execute();
    } finally {
      if (originalCommit === undefined) {
        delete process.env.CERTD_GIT_COMMIT;
      } else {
        process.env.CERTD_GIT_COMMIT = originalCommit;
      }
    }

    const files = await fs.promises.readdir(plugin.backupDir);
    assert.equal(files.length, 1);
    assert.match(files[0], /_SQLite\.zip$/);
    const zipPath = path.join(plugin.backupDir, files[0]);
    const manifest = await verifyBackupZip(zipPath);
    assert.equal(manifest.database_type, "sqlite");
    assert.equal(manifest.backup_source, "pipeline");
    assert.equal(manifest.certd_commit, "0123456789abcdef0123456789abcdef01234567");
    assert.ok(manifest.database_summary?.database_version?.startsWith("3."));
    assert.equal(manifest.database_summary?.admin_mode, "enterprise");
    assert.equal(manifest.database_summary?.user_count, 3);
    assert.equal(manifest.database_summary?.user_enabled_count, 2);
    assert.equal(manifest.database_summary?.project_count, 2);
    assert.equal(manifest.database_summary?.project_enabled_count, 1);
    assert.equal(manifest.database_summary?.pipeline_count, 3);
    assert.equal(manifest.database_summary?.pipeline_enabled_count, 2);
    assert.equal(manifest.database_summary?.last_pipeline_success_time, "2026-12-19T10:00:00.000Z");
    assert.equal(manifest.database_summary?.cert_count, 4);
    assert.equal(manifest.database_summary?.cert_active_count, 2);
    assert.equal(manifest.database_summary?.cert_inactive_count, 1);
    assert.equal(manifest.database_summary?.cert_revoked_count, 1);
    assert.equal(manifest.database_summary?.cert_expiring_30d_count, 1);

    const zip = await JSZip.loadAsync(await fs.promises.readFile(zipPath), { checkCRC32: true });
    const dumpEntry = Object.keys(zip.files).find(name => name.endsWith(".sqlite"));
    assert.ok(dumpEntry);
    const restoredPath = path.join(workDir, "restored.sqlite");
    await fs.promises.writeFile(restoredPath, await zip.files[dumpEntry!].async("nodebuffer"));
    assert.equal(execFileSync("sqlite3", [restoredPath, "PRAGMA integrity_check"]).toString().trim(), "ok");
    assert.equal(execFileSync("sqlite3", [restoredPath, "SELECT val FROM e2e_sample WHERE id=1"]).toString().trim(), "restore-ok");
    assert.equal(execFileSync("sqlite3", [restoredPath, "SELECT COUNT(*) FROM cd_cert_info"]).toString().trim(), "4");
  });
});
