import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDatabaseDump, buildMysqlDumpArgs, buildMysqlDumpEnv, buildPgDumpArgs, buildPgDumpEnv, normalizeDbBackupConfig } from "./backup.js";
import { DbAdapter } from "./index.js";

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

  it("mysql dump 参数不包含明文密码并使用安全环境变量", () => {
    const env = buildMysqlDumpEnv(
      {
        type: "mysql",
        host: "db.local",
        port: 3306,
        username: "backup",
        password: "p@ss word;'\"",
        database: "certd",
      },
      { PATH: "/usr/bin", MYSQL_PWD: "stale", MYSQL_HOST: "stale", MYSQL_TCP_PORT: "9999" }
    );
    assert.equal(env.MYSQL_PWD, "p@ss word;'\"");
    assert.equal(env.MYSQL_HOST, undefined);
    assert.equal(env.MYSQL_TCP_PORT, undefined);
    assert.equal(env.PATH, "/usr/bin");

    const args = buildMysqlDumpArgs({
      config: {
        type: "mysql",
        host: "db.local",
        port: 3306,
        username: "backup",
        password: "p@ss word;'\"",
        database: "certd",
      },
      outputPath: "/tmp/backup.sql",
      flavor: "mysql",
      ssl: { enabled: false, rejectUnauthorized: false, verifyIdentity: false },
    });
    assert.equal(args[0], "--no-defaults");
    assert.ok(args.includes("--single-transaction"));
    assert.ok(args.includes("--no-tablespaces"));
    assert.ok(args.includes("--result-file=/tmp/backup.sql"));
    assert.ok(args.includes("--protocol=TCP"));
    assert.ok(args.includes("--host=db.local"));
    assert.ok(args.includes("--port=3306"));
    assert.ok(args.includes("--user=backup"));
    assert.equal(args[args.length - 1], "certd");
    assert.equal(args.some(arg => arg.includes("p@ss")), false);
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
      ssl: { enabled: true, rejectUnauthorized: false, verifyIdentity: false, ca: "/certs/ca.pem" },
    });
    assert.ok(mysqlNoVerify.includes("--ssl-mode=REQUIRED"));
    assert.ok(mysqlNoVerify.includes("--ssl-ca=/certs/ca.pem"));

    const mysqlVerifyCa = buildMysqlDumpArgs({
      config: baseConfig,
      outputPath: "/tmp/backup.sql",
      flavor: "mysql",
      ssl: { enabled: true, rejectUnauthorized: true, verifyIdentity: false, ca: "/certs/ca.pem" },
    });
    assert.ok(mysqlVerifyCa.includes("--ssl-mode=VERIFY_CA"));

    const mysqlVerifyIdentity = buildMysqlDumpArgs({
      config: baseConfig,
      outputPath: "/tmp/backup.sql",
      flavor: "mysql",
      ssl: { enabled: true, rejectUnauthorized: true, verifyIdentity: true },
    });
    assert.ok(mysqlVerifyIdentity.includes("--ssl-mode=VERIFY_IDENTITY"));

    const mariadbVerify = buildMysqlDumpArgs({
      config: { ...baseConfig, type: "mariadb" },
      outputPath: "/tmp/backup.sql",
      flavor: "mariadb",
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
      ssl: { enabled: true, rejectUnauthorized: false, verifyIdentity: false },
    });
    assert.ok(mariadbNoVerify.includes("--skip-ssl-verify-server-cert"));
  });

  it("pg_dump 参数和密码/SSL 环境变量正确生成", () => {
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

    const noVerifyEnv = buildPgDumpEnv({
      config: { ...config, ssl: { rejectUnauthorized: false } },
      ssl: { enabled: true, rejectUnauthorized: false, verifyIdentity: false, ca: "/certs/ca.pem" },
      baseEnv: { PATH: "/usr/bin", PGSSLMODE: "disable", PGSSLROOTCERT: "/stale/ca.pem", PGPASSWORD: "stale" },
    });
    assert.equal(noVerifyEnv.PGPASSWORD, "pg secret");
    assert.equal(noVerifyEnv.PGSSLMODE, "require");
    assert.equal(noVerifyEnv.PGSSLROOTCERT, "/certs/ca.pem");
    assert.equal(noVerifyEnv.PGCONNECT_TIMEOUT, "15");

    const verifyEnv = buildPgDumpEnv({
      config: { ...config, ssl: { rejectUnauthorized: true } },
      ssl: { enabled: true, rejectUnauthorized: true, verifyIdentity: false, ca: "/certs/ca.pem", cert: "/certs/cert.pem", key: "/certs/key.pem" },
      baseEnv: {},
    });
    assert.equal(verifyEnv.PGSSLMODE, "verify-full");
    assert.equal(verifyEnv.PGSSLROOTCERT, "/certs/ca.pem");
    assert.equal(verifyEnv.PGSSLCERT, "/certs/cert.pem");
    assert.equal(verifyEnv.PGSSLKEY, "/certs/key.pem");

    const disabledEnv = buildPgDumpEnv({
      config: { ...config, ssl: false },
      ssl: { enabled: false, rejectUnauthorized: false, verifyIdentity: false },
      baseEnv: {},
    });
    assert.equal(disabledEnv.PGSSLMODE, "disable");
  });

  it("sqlite 备份复制数据库文件，缺失时失败", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-test-"));
    try {
      const dbFile = path.join(tempDir, "db.sqlite");
      const outputFile = path.join(tempDir, "backup.sqlite");
      await fs.promises.writeFile(dbFile, "sqlite-content");
      await createDatabaseDump({
        config: { type: "sqlite", database: dbFile },
        outputPath: outputFile,
        tempDir,
        logger: { info() {} } as any,
      });
      assert.equal(await fs.promises.readFile(outputFile, "utf8"), "sqlite-content");

      await assert.rejects(
        () =>
          createDatabaseDump({
            config: { type: "sqlite", database: path.join(tempDir, "missing.sqlite") },
            outputPath: path.join(tempDir, "missing.out"),
            tempDir,
            logger: { info() {} } as any,
          }),
        /SQLite数据库文件不存在/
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
            logger: { info() {} } as any,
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
            logger: { info() {} } as any,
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
});
