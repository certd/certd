import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import JSZip from "jszip";
import {
  buildIsolatedEnv,
  buildMysqlDumpArgs,
  buildPgDumpArgs,
  buildPgDumpEnv,
  createBackupArchive,
  createDatabaseDump,
  encryptBackupArchive,
  normalizeDbBackupConfig,
  runProcess,
  resolveSslConfig,
  withTempDir,
  writeMysqlCredentialsFile,
  writePgCredentialsFile,
} from "./backup/index.js";
import { DbAdapter } from "./index.js";

const logger = { info() {}, warn() {}, error() {} } as any;

function hasSqlite3Cli() {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    return true;
  } catch (e) {
    return false;
  }
}

function hasCommand(cmd: string, args: string[] = ["--version"]) {
  try {
    execFileSync(cmd, args, { stdio: "ignore" });
    return true;
  } catch (e) {
    return false;
  }
}

describe("database backup config and commands", () => {
  it("自动识别 sqlite、mysql、mariadb、postgres 配置", () => {
    const sqlite = normalizeDbBackupConfig({
      rawConfig: { type: "better-sqlite3", database: "./data/custom.sqlite" },
      env: {},
    });
    assert.deepEqual(sqlite, { type: "sqlite", database: "./data/custom.sqlite" });

    const mysql = normalizeDbBackupConfig({
      rawConfig: {
        type: "mysql",
        host: "db.local",
        port: "3307",
        username: "certd",
        password: "secret",
        database: "certd_db",
        ssl: { rejectUnauthorized: "false" },
      },
      env: {},
    });
    assert.equal(mysql.type, "mysql");
    assert.equal(mysql.host, "db.local");
    assert.equal(mysql.port, 3307);
    assert.equal(mysql.username, "certd");
    assert.equal(mysql.password, "secret");
    assert.equal(mysql.database, "certd_db");

    const mariadb = normalizeDbBackupConfig({
      rawConfig: { type: "mariadb", database: "certd" },
      env: {},
    });
    assert.equal(mariadb.type, "mariadb");

    const postgres = normalizeDbBackupConfig({
      rawConfig: {
        type: "postgres",
        host: "pg.local",
        port: 5433,
        username: "postgres",
        password: "secret",
        database: "certd",
      },
      env: {},
    });
    assert.equal(postgres.type, "postgres");
    assert.equal(postgres.port, 5433);
  });

  it("配置缺失时从 certd 数据库环境变量回退读取", () => {
    const config = normalizeDbBackupConfig({
      rawConfig: {},
      env: {
        certd_typeorm_dataSource_default_type: "mysql",
        certd_typeorm_dataSource_default_host: "127.0.0.1",
        certd_typeorm_dataSource_default_port: "3306",
        certd_typeorm_dataSource_default_username: "root",
        certd_typeorm_dataSource_default_password: "pwd",
        certd_typeorm_dataSource_default_database: "certd",
      },
    });
    assert.deepEqual(config, {
      type: "mysql",
      host: "127.0.0.1",
      port: 3306,
      socketPath: undefined,
      username: "root",
      password: "pwd",
      database: "certd",
      ssl: undefined,
    });
  });

  it("不支持的数据库类型和非法端口直接报错", () => {
    assert.throws(() => normalizeDbBackupConfig({ rawConfig: { type: "oracle", database: "x" }, env: {} }), /不支持自动备份/);
    assert.throws(
      () =>
        normalizeDbBackupConfig({
          rawConfig: { type: "mysql", database: "certd", port: "abc" },
          env: {},
        }),
      /数据库端口配置无效/
    );
    assert.throws(() => normalizeDbBackupConfig({ rawConfig: { type: "postgres" }, env: {} }), /缺少 database/);
  });

  it("DbAdapter 根据当前 TypeORM 配置返回备份配置", () => {
    const adapter = new DbAdapter();
    adapter.dbType = "postgres";
    adapter.dataSourceConfig = {
      type: "postgres",
      host: "127.0.0.1",
      port: 5432,
      username: "certd",
      password: "secret",
      database: "certd",
    };
    const config = adapter.getBackupConfig();
    assert.equal(config.type, "postgres");
    assert.equal(config.database, "certd");
  });

  it("子进程环境使用白名单并清除宿主机 PG/MySQL 遗留连接配置", () => {
    const env = buildIsolatedEnv(
      {},
      {
        PATH: "/usr/bin",
        HOME: "/home/certd",
        PGPASSWORD: "leak",
        PGSSLMODE: "require",
        PGSSLROOTCERT: "/leak/ca.pem",
        PGSSLCERT: "/leak/cert.pem",
        PGSSLKEY: "/leak/key.pem",
        PGPASSFILE: "/leak/.pgpass",
        MYSQL_PWD: "leak",
        MYSQL_HOST: "leak",
        SSL_CERT_FILE: "/leak/ssl-cert",
        UNRELATED_SECRET: "leak",
      }
    );
    assert.equal(env.PATH, "/usr/bin");
    assert.equal(env.HOME, "/home/certd");
    for (const key of [
      "PGPASSWORD",
      "PGSSLMODE",
      "PGSSLROOTCERT",
      "PGSSLCERT",
      "PGSSLKEY",
      "PGPASSFILE",
      "MYSQL_PWD",
      "MYSQL_HOST",
      "SSL_CERT_FILE",
      "UNRELATED_SECRET",
    ]) {
      assert.equal(env[key], undefined, `${key} should be isolated`);
    }
  });

  it("MySQL 使用临时 option file 传递凭据并正确转义特殊字符", async () => {
    await withTempDir("db-backup-cred-test-", async dir => {
      const password = "p@ss\"word\\ #;'";
      const filePath = await writeMysqlCredentialsFile(dir, password);
      const content = await fs.promises.readFile(filePath, "utf8");
      assert.equal(content, '[client]\npassword="p@ss\\"word\\\\ #;\'"\n');
      const stat = await fs.promises.stat(filePath);
      assert.equal(stat.mode & 0o777, 0o600);

      const noPasswordFile = await writeMysqlCredentialsFile(dir, undefined);
      assert.equal(await fs.promises.readFile(noPasswordFile, "utf8"), "[client]\n");
    });
  });

  it("pgpass 临时文件正确转义冒号、反斜杠并拒绝换行", async () => {
    await withTempDir("db-backup-cred-test-", async dir => {
      const filePath = await writePgCredentialsFile(dir, {
        type: "postgres",
        host: "pg.local",
        port: 5432,
        username: "u:ser",
        password: "p:a\\ss",
        database: "certd",
      });
      const content = await fs.promises.readFile(filePath, "utf8");
      assert.equal(content, "pg.local:5432:certd:u\\:ser:p\\:a\\\\ss\n");
      const stat = await fs.promises.stat(filePath);
      assert.equal(stat.mode & 0o777, 0o600);

      await assert.rejects(
        () =>
          writePgCredentialsFile(dir, {
            type: "postgres",
            database: "certd",
            password: "line1\nline2",
          }),
        /不支持的换行符/
      );
    });
  });

  it("MySQL dump 参数通过 defaults-file 隔离全局配置且不包含明文密码", () => {
    const config = {
      type: "mysql" as const,
      host: "db.local",
      port: 3306,
      username: "backup",
      password: "p@ss word;'\"",
      database: "certd",
    };
    const args = buildMysqlDumpArgs({
      config,
      outputPath: "/tmp/backup.sql",
      flavor: "mysql",
      credentialsFile: "/tmp/cred/client.cnf",
      ssl: { enabled: false, rejectUnauthorized: false, verifyIdentity: false },
    });
    assert.equal(args[0], "--defaults-file=/tmp/cred/client.cnf");
    assert.ok(args.includes("--single-transaction"));
    assert.ok(args.includes("--skip-add-locks"));
    assert.ok(args.includes("--no-tablespaces"));
    assert.ok(args.includes("--result-file=/tmp/backup.sql"));
    assert.ok(args.includes("--protocol=TCP"));
    assert.ok(args.includes("--host=db.local"));
    assert.ok(args.includes("--port=3306"));
    assert.ok(args.includes("--user=backup"));
    assert.equal(args[args.length - 1], "certd");
    assert.equal(args.some(arg => arg.includes("p@ss")), false);
    assert.equal(args.includes("--no-defaults"), false);
  });

  it("mysql/mariadb SSL 参数按客户端类型和校验配置生成", () => {
    const baseConfig = {
      type: "mysql" as const,
      host: "db.local",
      port: 3306,
      username: "backup",
      database: "certd",
    };
    const mysqlNoVerify = buildMysqlDumpArgs({
      config: baseConfig,
      outputPath: "/tmp/backup.sql",
      flavor: "mysql",
      credentialsFile: "/tmp/client.cnf",
      ssl: { enabled: true, rejectUnauthorized: false, verifyIdentity: false, ca: "/certs/ca.pem" },
    });
    assert.ok(mysqlNoVerify.includes("--ssl-mode=REQUIRED"));
    assert.ok(mysqlNoVerify.includes("--ssl-ca=/certs/ca.pem"));

    const mysqlVerifyCa = buildMysqlDumpArgs({
      config: baseConfig,
      outputPath: "/tmp/backup.sql",
      flavor: "mysql",
      credentialsFile: "/tmp/client.cnf",
      ssl: { enabled: true, rejectUnauthorized: true, verifyIdentity: false, ca: "/certs/ca.pem" },
    });
    assert.ok(mysqlVerifyCa.includes("--ssl-mode=VERIFY_CA"));

    const mysqlVerifyIdentity = buildMysqlDumpArgs({
      config: baseConfig,
      outputPath: "/tmp/backup.sql",
      flavor: "mysql",
      credentialsFile: "/tmp/client.cnf",
      ssl: { enabled: true, rejectUnauthorized: true, verifyIdentity: true },
    });
    assert.ok(mysqlVerifyIdentity.includes("--ssl-mode=VERIFY_IDENTITY"));

    const mariadbVerify = buildMysqlDumpArgs({
      config: { ...baseConfig, type: "mariadb" },
      outputPath: "/tmp/backup.sql",
      flavor: "mariadb",
      credentialsFile: "/tmp/client.cnf",
      ssl: { enabled: true, rejectUnauthorized: true, verifyIdentity: false, ca: "/certs/ca.pem", cert: "/certs/client.pem", key: "/certs/client.key" },
    });
    assert.ok(mariadbVerify.includes("--ssl"));
    assert.ok(mariadbVerify.includes("--ssl-verify-server-cert"));
    assert.ok(mariadbVerify.includes("--ssl-ca=/certs/ca.pem"));
    assert.ok(mariadbVerify.includes("--ssl-cert=/certs/client.pem"));
    assert.ok(mariadbVerify.includes("--ssl-key=/certs/client.key"));
    assert.equal(mariadbVerify.includes("--ssl-mode=VERIFY_CA"), false);

    const mariadbNoVerify = buildMysqlDumpArgs({
      config: { ...baseConfig, type: "mariadb" },
      outputPath: "/tmp/backup.sql",
      flavor: "mariadb",
      credentialsFile: "/tmp/client.cnf",
      ssl: { enabled: true, rejectUnauthorized: false, verifyIdentity: false },
    });
    assert.ok(mariadbNoVerify.includes("--skip-ssl-verify-server-cert"));
  });

  it("pg_dump 参数和隔离后的环境变量正确生成，不继承宿主机连接配置", () => {
    const config = {
      type: "postgres" as const,
      host: "pg.local",
      port: 5433,
      username: "backup",
      password: "pg secret",
      database: "certd",
    };
    const args = buildPgDumpArgs({ config, outputPath: "/tmp/backup.sql" });
    assert.ok(args.includes("--no-password"));
    assert.ok(args.includes("--format=plain"));
    assert.ok(args.includes("--file=/tmp/backup.sql"));
    assert.ok(args.includes("--host=pg.local"));
    assert.ok(args.includes("--port=5433"));
    assert.ok(args.includes("--username=backup"));
    assert.ok(args.includes("--dbname=certd"));
    assert.equal(args.some(arg => arg.includes("pg secret")), false);

    const pollutedBaseEnv = {
      PATH: "/usr/bin",
      PGPASSWORD: "stale-password",
      PGSSLMODE: "require",
      PGSSLROOTCERT: "/stale/ca.pem",
      PGSSLCERT: "/stale/cert.pem",
      PGSSLKEY: "/stale/key.pem",
      PGPASSFILE: "/stale/.pgpass",
      MYSQL_PWD: "stale",
    };
    const disabledEnv = buildPgDumpEnv({
      config: { ...config, ssl: undefined },
      ssl: { enabled: false, rejectUnauthorized: false, verifyIdentity: false },
      credentialsFile: "/tmp/cred/.pgpass",
      baseEnv: pollutedBaseEnv,
    });
    assert.equal(disabledEnv.PGPASSFILE, "/tmp/cred/.pgpass");
    assert.equal(disabledEnv.PGSSLMODE, "disable");
    assert.equal(disabledEnv.PGCONNECT_TIMEOUT, "15");
    assert.equal(disabledEnv.PGPASSWORD, undefined);
    assert.equal(disabledEnv.PGSSLROOTCERT, undefined);
    assert.equal(disabledEnv.PGSSLCERT, undefined);
    assert.equal(disabledEnv.PGSSLKEY, undefined);
    assert.equal(disabledEnv.MYSQL_PWD, undefined);

    const noVerifyEnv = buildPgDumpEnv({
      config: { ...config, ssl: { rejectUnauthorized: false } },
      ssl: { enabled: true, rejectUnauthorized: false, verifyIdentity: false, ca: "/certs/ca.pem" },
      credentialsFile: "/tmp/cred/.pgpass",
      baseEnv: pollutedBaseEnv,
    });
    assert.equal(noVerifyEnv.PGSSLMODE, "require");
    assert.equal(noVerifyEnv.PGSSLROOTCERT, "/certs/ca.pem");
    assert.equal(noVerifyEnv.PGPASSWORD, undefined);

    const verifyEnv = buildPgDumpEnv({
      config: { ...config, ssl: { rejectUnauthorized: true } },
      ssl: { enabled: true, rejectUnauthorized: true, verifyIdentity: false, ca: "/certs/ca.pem", cert: "/certs/cert.pem", key: "/certs/key.pem" },
      credentialsFile: "/tmp/cred/.pgpass",
      baseEnv: pollutedBaseEnv,
    });
    assert.equal(verifyEnv.PGSSLMODE, "verify-full");
    assert.equal(verifyEnv.PGSSLROOTCERT, "/certs/ca.pem");
    assert.equal(verifyEnv.PGSSLCERT, "/certs/cert.pem");
    assert.equal(verifyEnv.PGSSLKEY, "/certs/key.pem");
  });

  it("SSL PEM 内容写入 0600 文件，外部私钥文件校验真实路径和权限", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-ssl-test-"));
    try {
      const pemSsl = await resolveSslConfig(
        {
          rejectUnauthorized: false,
          ca: "-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----",
          key: "-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----",
        },
        tempDir
      );
      assert.equal(pemSsl.enabled, true);
      assert.equal(pemSsl.rejectUnauthorized, false);
      const keyStat = await fs.promises.stat(pemSsl.key as string);
      assert.equal(keyStat.mode & 0o777, 0o600);

      const externalKey = path.join(tempDir, "external.pem");
      await fs.promises.writeFile(externalKey, "KEY", { mode: 0o600 });
      await fs.promises.chmod(externalKey, 0o600);
      const okSsl = await resolveSslConfig({ key: externalKey }, tempDir);
      assert.equal(okSsl.key, await fs.promises.realpath(externalKey));

      const linkKey = path.join(tempDir, "link.pem");
      await fs.promises.symlink(externalKey, linkKey);
      const linkSsl = await resolveSslConfig({ key: linkKey }, tempDir);
      assert.equal(linkSsl.key, await fs.promises.realpath(externalKey));

      const wideKey = path.join(tempDir, "wide.pem");
      await fs.promises.writeFile(wideKey, "KEY", { mode: 0o644 });
      await fs.promises.chmod(wideKey, 0o644);
      await assert.rejects(() => resolveSslConfig({ key: wideKey }, tempDir), /私钥文件权限过宽/);

      await assert.rejects(() => resolveSslConfig({ ca: tempDir }, tempDir), /不是普通文件/);
      await assert.rejects(() => resolveSslConfig({ ca: path.join(tempDir, "missing.pem") }, tempDir), /配置文件不存在/);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("子进程执行支持输出捕获、错误脱敏、超时和取消", async () => {
    const env = buildIsolatedEnv();
    const okResult = await runProcess({
      cmd: process.execPath,
      args: ["-e", "console.log('hello')"],
      env,
      logger,
      captureStdout: true,
      timeoutMs: 5000,
    });
    assert.equal(okResult.stdout.trim(), "hello");

    await assert.rejects(
      () =>
        runProcess({
          cmd: process.execPath,
          args: ["-e", "console.error('bad secret123'); process.exit(2)"],
          env,
          logger,
          timeoutMs: 5000,
          secrets: ["secret123"],
        }),
      error => {
        const message = (error as Error).message;
        assert.match(message, /bad \*\*\*/);
        assert.equal(message.includes("secret123"), false);
        return true;
      }
    );

    await assert.rejects(
      () =>
        runProcess({
          cmd: process.execPath,
          args: ["-e", "setInterval(() => {}, 1000)"],
          env,
          logger,
          timeoutMs: 100,
        }),
      /执行超时/
    );

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(
      () =>
        runProcess({
          cmd: process.execPath,
          args: ["-e", "setInterval(() => {}, 1000)"],
          env,
          logger,
          timeoutMs: 5000,
          signal: controller.signal,
        }),
      /数据库备份已取消/
    );
  });

  it("sqlite 备份文件不存在时失败", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-sqlite-test-"));
    try {
      await assert.rejects(
        () =>
          createDatabaseDump({
            config: { type: "sqlite", database: path.join(tempDir, "missing.sqlite") },
            outputPath: path.join(tempDir, "missing.out"),
            tempDir,
            logger,
          }),
        /SQLite数据库文件不存在/
      );
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  const sqliteTest = hasSqlite3Cli() ? it : it.skip;
  sqliteTest("sqlite 使用一致性备份生成可查询的数据库副本", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-sqlite-test-"));
    try {
      const dbFile = path.join(tempDir, "db.sqlite");
      execFileSync("sqlite3", [dbFile, "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES(1, 'sqlite-row');"]);
      const outputFile = path.join(tempDir, "backup.sqlite");
      await createDatabaseDump({
        config: { type: "sqlite", database: dbFile },
        outputPath: outputFile,
        tempDir,
        logger,
      });
      const value = execFileSync("sqlite3", [outputFile, "SELECT v FROM t WHERE id=1"]).toString().trim();
      assert.equal(value, "sqlite-row");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("OpenSSL 加密备份文件后可用密码解密，错误密码无法解开", async () => {
    let hasOpenSsl = true;
    try {
      execFileSync("openssl", ["version"], { stdio: "ignore" });
    } catch (e) {
      hasOpenSsl = false;
    }
    if (!hasOpenSsl) {
      return;
    }
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-enc-test-"));
    try {
      const inputPath = path.join(tempDir, "backup.zip");
      const outputPath = path.join(tempDir, "backup.zip.enc");
      const decryptedPath = path.join(tempDir, "decrypted.zip");
      await fs.promises.writeFile(inputPath, "zip-content-密码");
      const password = "p@ss word:中文!'\"";
      const result = await encryptBackupArchive({
        inputPath,
        outputPath,
        password,
        logger,
        timeoutMs: 10000,
      });
      assert.ok(result.size > 0);
      assert.match(result.sha256, /^[0-9a-f]{64}$/);
      const encryptedContent = await fs.promises.readFile(outputPath);
      assert.equal(encryptedContent.subarray(0, 8).toString(), "Salted__");
      assert.equal(encryptedContent.toString("utf8").includes("zip-content"), false);

      const passwordFile = path.join(tempDir, "password.txt");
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
        outputPath,
        "-out",
        decryptedPath,
        "-pass",
        `file:${passwordFile}`,
      ]);
      assert.equal(await fs.promises.readFile(decryptedPath, "utf8"), "zip-content-密码");

      const wrongPasswordFile = path.join(tempDir, "wrong-password.txt");
      await fs.promises.writeFile(wrongPasswordFile, "wrong-password", { mode: 0o600 });
      assert.throws(() =>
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
          outputPath,
          "-out",
          decryptedPath,
          "-pass",
          `file:${wrongPasswordFile}`,
        ], { stdio: "ignore" })
      );
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("缺少客户端工具时给出明确错误，并清理/保护 SSL 内容", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-tool-test-"));
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = "";
      await assert.rejects(
        () =>
          createDatabaseDump({
            config: { type: "mysql", database: "certd", password: "secret" },
            outputPath: path.join(tempDir, "mysql.sql"),
            tempDir,
            logger,
          }),
        /未找到可用的 MySQL 备份命令/
      );
      await assert.rejects(
        () =>
          createDatabaseDump({
            config: {
              type: "postgres",
              database: "certd",
              ssl: { ca: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----" },
            },
            outputPath: path.join(tempDir, "pg.sql"),
            tempDir,
            logger,
          }),
        /未找到 pg_dump 命令/
      );
      const caFile = path.join(tempDir, "ssl-ca.pem");
      assert.equal(await fs.promises.readFile(caFile, "utf8"), "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----");
      const stat = await fs.promises.stat(caFile);
      assert.equal(stat.mode & 0o777, 0o600);
    } finally {
      process.env.PATH = originalPath;
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("ZIP 包含数据库文件、实际上传文件和 manifest 校验信息", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-archive-test-"));
    try {
      const dumpPath = path.join(tempDir, "db_backup_test_mysql.sql");
      await fs.promises.writeFile(dumpPath, "dump-data");
      const uploadDir = path.join(tempDir, "data", "upload");
      await fs.promises.mkdir(path.join(uploadDir, "private"), { recursive: true });
      await fs.promises.writeFile(path.join(uploadDir, "private", "a.txt"), "upload-a");
      await fs.promises.writeFile(path.join(uploadDir, "root.txt"), "upload-root");
      const outsideFile = path.join(tempDir, "outside.txt");
      await fs.promises.writeFile(outsideFile, "outside");
      await fs.promises.symlink(outsideFile, path.join(uploadDir, "outside-link.txt"));

      const zipPath = path.join(tempDir, "backup.zip");
      const archive = await createBackupArchive({
        dumpPath,
        dumpFilename: "db_backup_test_mysql.sql",
        dbType: "mysql",
        outputZipPath: zipPath,
        uploadDir,
        withUpload: true,
        logger,
      });
      assert.equal(archive.manifest.format_version, 1);
      assert.equal(archive.manifest.database_type, "mysql");
      assert.equal(archive.manifest.files.length, 3);
      const dumpManifest = archive.manifest.files.find(file => file.name === "db_backup_test_mysql.sql");
      assert.ok(dumpManifest);
      assert.equal(dumpManifest.size, 9);
      assert.equal(dumpManifest.sha256, crypto.createHash("sha256").update("dump-data").digest("hex"));

      const zip = await JSZip.loadAsync(await fs.promises.readFile(zipPath), { checkCRC32: true });
      const entries = Object.keys(zip.files).filter(name => !zip.files[name].dir);
      assert.ok(entries.includes("db_backup_test_mysql.sql"));
      assert.ok(entries.includes("manifest.json"));
      assert.ok(entries.includes("upload/private/a.txt"));
      assert.ok(entries.includes("upload/root.txt"));
      assert.equal(entries.includes("upload/outside-link.txt"), false);
      assert.equal(await zip.files["upload/private/a.txt"].async("string"), "upload-a");
      const manifestJson = JSON.parse(await zip.files["manifest.json"].async("string"));
      assert.deepEqual(manifestJson, archive.manifest);
      const zipStat = await fs.promises.stat(zipPath);
      assert.equal(zipStat.mode & 0o777, 0o600);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("ZIP密码模式生成标准加密ZIP，可用常见解压工具验证和读取", async () => {
    if (!hasCommand("unzip", ["-v"])) {
      return;
    }
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-zip-pwd-test-"));
    try {
      const dumpPath = path.join(tempDir, "db_backup_test_mysql.sql");
      await fs.promises.writeFile(dumpPath, "dump-data-中文");
      const uploadDir = path.join(tempDir, "upload-root");
      await fs.promises.mkdir(uploadDir, { recursive: true });
      await fs.promises.writeFile(path.join(uploadDir, "a.txt"), "upload-a");
      const zipPath = path.join(tempDir, "backup.zip");
      const archive = await createBackupArchive({
        dumpPath,
        dumpFilename: "db_backup_test_mysql.sql",
        dbType: "mysql",
        outputZipPath: zipPath,
        uploadDir,
        withUpload: true,
        zipPassword: "zip-pass:中文!",
        logger,
      });
      assert.equal(archive.manifest.files.length, 2);
      const list = execFileSync("unzip", ["-P", "zip-pass:中文!", "-t", zipPath]).toString();
      assert.match(list, /No errors detected/);
      const manifestText = execFileSync("unzip", ["-P", "zip-pass:中文!", "-p", zipPath, "manifest.json"]).toString("utf8");
      assert.deepEqual(JSON.parse(manifestText), archive.manifest);
      const dumpText = execFileSync("unzip", ["-P", "zip-pass:中文!", "-p", zipPath, "db_backup_test_mysql.sql"]).toString("utf8");
      assert.equal(dumpText, "dump-data-中文");
      const uploadText = execFileSync("unzip", ["-P", "zip-pass:中文!", "-p", zipPath, "upload/a.txt"]).toString("utf8");
      assert.equal(uploadText, "upload-a");
      assert.throws(() => execFileSync("unzip", ["-P", "wrong-password", "-t", zipPath], { stdio: "ignore" }));
      const stat = await fs.promises.stat(zipPath);
      assert.equal(stat.mode & 0o777, 0o600);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("withTempDir 在回调异常时清理敏感临时目录", async () => {
    let capturedDir = "";
    await assert.rejects(
      () =>
        withTempDir("db-backup-temp-test-", async dir => {
          capturedDir = dir;
          await fs.promises.writeFile(path.join(dir, "secret"), "secret", { mode: 0o600 });
          throw new Error("boom");
        }),
      /boom/
    );
    assert.equal(fs.existsSync(capturedDir), false);
  });
});
