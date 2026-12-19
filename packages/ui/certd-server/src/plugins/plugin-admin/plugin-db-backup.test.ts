import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import esmock from "esmock";
import JSZip from "jszip";
import { execFileSync } from "node:child_process";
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
  } = {}) {
    const sshCalls: any[] = [];
    const dumpCalls: any[] = [];
    const logger = { info() {}, warn() {}, error() {}, addSecret() {} };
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
      },
    });
    const plugin = new loaded.DBBackupPlugin();
    plugin.checkAdmin = () => {};
    plugin.getAccess = async () => ({ windows: false });
    const dbConfig = opts.dbConfig || { type: "sqlite", database: path.join(workDir, "db.sqlite") };
    plugin.ctx = {
      logger,
      serviceGetter: {
        get: async (name: string) => {
          if (name === "dbBackupConfig") {
            return dbConfig;
          }
          throw new Error(`unexpected service: ${name}`);
        },
      },
    } as any;
    plugin.logger = logger as any;
    return { plugin, sshCalls, dumpCalls, logger };
  }

  function configureLocalBackup(plugin: any) {
    Object.assign(plugin, {
      backupMode: "local",
      backupDir: path.join(workDir, "out"),
      filePrefix: "db_backup",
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
    assert.ok(script.includes("-name 'db'\\'' ; touch /tmp/also-no_*.zip'"));
  });

  it("rejects path-like filename prefixes before creating temporary files", async () => {
    const { plugin } = await loadPlugin();
    Object.assign(plugin, { filePrefix: "../../outside", retainDays: 0, backupMode: "local" });

    await assert.rejects(() => plugin.execute(), /备份文件前缀格式无效/);
  });

  it("rejects non-integer retention days", async () => {
    const { plugin } = await loadPlugin();
    Object.assign(plugin, { filePrefix: "db_backup", retainDays: "1; touch /tmp/no", backupMode: "ssh" });

    await assert.rejects(() => plugin.execute(), /保留天数必须是非负整数/);
  });

  it("自动按当前数据库类型生成 zip 并保存本地备份", async () => {
    const { plugin, dumpCalls } = await loadPlugin({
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
    assert.match(dumpCalls[0].outputPath, /db_backup_\d{8}_\d{6}_\d{3}_[0-9a-f]{4}_mysql\.sql$/);
    const files = await fs.promises.readdir(plugin.backupDir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^db_backup_\d{8}_\d{6}_\d{3}_[0-9a-f]{4}_mysql\.zip$/);
    const zip = await JSZip.loadAsync(await fs.promises.readFile(path.join(plugin.backupDir, files[0])));
    const entries = Object.keys(zip.files).filter(name => !zip.files[name].dir);
    assert.equal(entries.length, 2);
    assert.ok(entries.includes("manifest.json"));
    assert.ok(entries.some(name => /^db_backup_\d{8}_\d{6}_\d{3}_[0-9a-f]{4}_mysql\.sql$/.test(name)));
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
    assert.match(pgFiles[0], /^db_backup_\d{8}_\d{6}_\d{3}_[0-9a-f]{4}_postgres\.zip$/);
    const pgZip = await JSZip.loadAsync(await fs.promises.readFile(path.join(pg.plugin.backupDir, pgFiles[0])));
    const pgEntries = Object.keys(pgZip.files).filter(name => !pgZip.files[name].dir);
    assert.equal(pgEntries.length, 2);
    assert.ok(pgEntries.includes("manifest.json"));
    assert.ok(pgEntries.some(name => /^db_backup_\d{8}_\d{6}_\d{3}_[0-9a-f]{4}_postgres\.sql$/.test(name)));

    await fs.promises.rm(pg.plugin.backupDir, { recursive: true, force: true });
    const sqlite = await loadPlugin();
    configureLocalBackup(sqlite.plugin);
    await sqlite.plugin.execute();
    const sqliteFiles = await fs.promises.readdir(sqlite.plugin.backupDir);
    assert.match(sqliteFiles[0], /^db_backup_\d{8}_\d{6}_\d{3}_[0-9a-f]{4}_sqlite\.zip$/);
    const sqliteZip = await JSZip.loadAsync(await fs.promises.readFile(path.join(sqlite.plugin.backupDir, sqliteFiles[0])));
    const sqliteEntries = Object.keys(sqliteZip.files).filter(name => !sqliteZip.files[name].dir);
    assert.equal(sqliteEntries.length, 2);
    assert.ok(sqliteEntries.includes("manifest.json"));
    assert.ok(sqliteEntries.some(name => /^db_backup_\d{8}_\d{6}_\d{3}_[0-9a-f]{4}_sqlite\.sqlite$/.test(name)));
  });

  it("设置OpenSSL密钥后只保存加密的 zip.enc 文件并可解密", async () => {
    let hasOpenSsl = true;
    try {
      execFileSync("openssl", ["version"], { stdio: "ignore" });
    } catch (e) {
      hasOpenSsl = false;
    }
    if (!hasOpenSsl) {
      return;
    }
    const { plugin } = await loadPlugin({
      dbConfig: { type: "postgres", database: "certd" },
    });
    const password = "p@ss word:中文!";
    configureLocalBackup(plugin);
    plugin.backupPassword = password;
    await plugin.execute();

    const files = await fs.promises.readdir(plugin.backupDir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^db_backup_\d{8}_\d{6}_\d{3}_[0-9a-f]{4}_postgres\.zip\.enc$/);
    const encPath = path.join(plugin.backupDir, files[0]);
    const decPath = path.join(workDir, "decrypted.zip");
    const passwordFile = path.join(workDir, "password.txt");
    await fs.promises.writeFile(passwordFile, password, { mode: 0o600 });
    execFileSync("openssl", [
      "enc",
      "-d",
      "-aes-256-cbc",
      "-md",
      "sha256",
      "-pbkdf2",
      "-iter",
      "200000",
      "-in",
      encPath,
      "-out",
      decPath,
      "-pass",
      `file:${passwordFile}`,
    ]);
    const zip = await JSZip.loadAsync(await fs.promises.readFile(decPath), { checkCRC32: true });
    const entries = Object.keys(zip.files).filter(name => !zip.files[name].dir);
    assert.equal(entries.length, 2);
    assert.ok(entries.includes("manifest.json"));
    assert.ok(entries.some(name => /_postgres\.sql$/.test(name)));
  });

  it("设置ZIP密码后生成标准密码保护ZIP，可用unzip验证", async () => {
    let hasUnzip = true;
    try {
      execFileSync("unzip", ["-v"], { stdio: "ignore" });
    } catch (e) {
      hasUnzip = false;
    }
    if (!hasUnzip) {
      return;
    }
    const { plugin } = await loadPlugin({
      dbConfig: { type: "mysql", database: "certd" },
    });
    const zipPassword = "zip-pass-123";
    configureLocalBackup(plugin);
    plugin.zipPassword = zipPassword;
    await plugin.execute();

    const files = await fs.promises.readdir(plugin.backupDir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^db_backup_\d{8}_\d{6}_\d{3}_[0-9a-f]{4}_mysql\.zip$/);
    const zipPath = path.join(plugin.backupDir, files[0]);
    const list = execFileSync("unzip", ["-P", zipPassword, "-t", zipPath]).toString();
    assert.match(list, /No errors detected/);
    const manifestText = execFileSync("unzip", ["-P", zipPassword, "-p", zipPath, "manifest.json"]).toString("utf8");
    assert.match(manifestText, /"database_type": "mysql"/);
  });

  it("同时填写ZIP密码和OpenSSL密钥时拒绝执行", async () => {
    const { plugin } = await loadPlugin();
    configureLocalBackup(plugin);
    plugin.zipPassword = "zip-pass";
    plugin.backupPassword = "openssl-key";
    await assert.rejects(() => plugin.execute(), /只能填写一个/);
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

  it("无法获取数据库配置时失败而不是返回成功", async () => {
    const { plugin } = await loadPlugin();
    delete (plugin.ctx as any).serviceGetter;
    configureLocalBackup(plugin);
    await assert.rejects(() => plugin.execute(), /无法获取当前数据库配置/);
  });

  it("本地过期清理只删除当前前缀的 zip 备份文件", async () => {
    const { plugin } = await loadPlugin();
    configureLocalBackup(plugin);
    plugin.retainDays = 20;
    const outDir = plugin.backupDir;
    await fs.promises.mkdir(outDir, { recursive: true });
    const oldDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const oldBackup = path.join(outDir, "db_backup_20200101_000000_sqlite.zip");
    const oldEncBackup = path.join(outDir, "db_backup_20200101_000001_pg.zip.enc");
    const oldOther = path.join(outDir, "unrelated.txt");
    await fs.promises.writeFile(oldBackup, "old");
    await fs.promises.writeFile(oldEncBackup, "old-enc");
    await fs.promises.writeFile(oldOther, "keep");
    await fs.promises.utimes(oldBackup, oldDate, oldDate);
    await fs.promises.utimes(oldEncBackup, oldDate, oldDate);
    await fs.promises.utimes(oldOther, oldDate, oldDate);

    const source = path.join(workDir, "new.zip");
    await fs.promises.writeFile(source, "new");
    await (plugin as any).localBackup(source, outDir, path.join(outDir, "db_backup_20261219_000000_postgres.zip"));

    assert.equal(fs.existsSync(oldBackup), false);
    assert.equal(fs.existsSync(oldEncBackup), false);
    assert.equal(fs.existsSync(oldOther), true);
    assert.equal(fs.existsSync(path.join(outDir, "db_backup_20261219_000000_postgres.zip")), true);
  });
});
