import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import {
  buildIsolatedEnv,
  buildMysqlDumpArgs,
  buildMysqlEngineCheckArgs,
  buildPgDumpArgs,
  buildPgDumpEnv,
  createBackupArchive,
  rewritePgDumpForRestore,
  createDatabaseDump,
  decryptBackupArchive,
  encryptBackupArchive,
  loadBackupPublicKey,
  extractBackupZipEntry,
  extractBackupZipEntryToFile,
  createBackupSigningKey,
  normalizeDbBackupConfig,
  readBackupZipManifest,
  restoreDatabaseFromBackup,
  isCompatibleDatabaseType,
  runProcess,
  resolveSslConfig,
  verifyBackupZip,
  inspectBackupZipEncryption,
  withTempDir,
  writeMysqlCredentialsFile,
  writePgCredentialsFile,
} from "./backup/index.js";
import { DbAdapter } from "./index.js";
import { createRequire } from "node:module";
const CRC32 = createRequire(import.meta.url)("crc-32");
import { canonicalizeManifestForSigning } from "./backup/signing.js";

const logger = { info() {}, warn() {}, error() {} } as any;

function buildStoredZip(
  entries: Array<{
    name: string;
    data: string | Buffer;
    localName?: string;
    centralName?: string;
    localMethod?: number;
    centralMethod?: number;
    localFlags?: number;
    centralFlags?: number;
    localCrc32?: number;
    centralCrc32?: number;
    localCompressedSize?: number;
    centralCompressedSize?: number;
    localUncompressedSize?: number;
    centralUncompressedSize?: number;
    localExtra?: Buffer;
    centralExtra?: Buffer;
    centralLocalOffset?: number;
    dataDescriptor?: {
      crc32?: number;
      compressedSize?: number;
      uncompressedSize?: number;
      withSignature?: boolean;
    };
  }>
) {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const crcValue = CRC32.buf(data) >>> 0;
    const localName = Buffer.from(entry.localName ?? entry.name, "utf8");
    const centralName = Buffer.from(entry.centralName ?? entry.name, "utf8");
    const localMethod = entry.localMethod ?? 0;
    const centralMethod = entry.centralMethod ?? 0;
    const usesDataDescriptor = entry.dataDescriptor != null;
    const localFlags = entry.localFlags ?? (usesDataDescriptor ? 0x0008 : 0);
    const centralFlags = entry.centralFlags ?? (usesDataDescriptor ? 0x0008 : 0);
    const localExtra = entry.localExtra ?? Buffer.alloc(0);
    const centralExtra = entry.centralExtra ?? Buffer.alloc(0);
    const localCrc32 = entry.localCrc32 ?? (usesDataDescriptor ? 0 : crcValue);
    const localCompressedSize = entry.localCompressedSize ?? (usesDataDescriptor ? 0 : data.length);
    const localUncompressedSize = entry.localUncompressedSize ?? (usesDataDescriptor ? 0 : data.length);
    const centralCrc32 = entry.centralCrc32 ?? crcValue;
    const centralCompressedSize = entry.centralCompressedSize ?? data.length;
    const centralUncompressedSize = entry.centralUncompressedSize ?? data.length;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(localFlags, 6);
    localHeader.writeUInt16LE(localMethod, 8);
    localHeader.writeUInt32LE(localCrc32, 14);
    localHeader.writeUInt32LE(localCompressedSize, 18);
    localHeader.writeUInt32LE(localUncompressedSize, 22);
    localHeader.writeUInt16LE(localName.length, 26);
    localHeader.writeUInt16LE(localExtra.length, 28);
    localParts.push(localHeader, localName, localExtra, data);
    let descriptorLength = 0;
    if (entry.dataDescriptor) {
      const withSignature = entry.dataDescriptor.withSignature !== false;
      const descriptor = Buffer.alloc(withSignature ? 16 : 12);
      let offset = 0;
      if (withSignature) {
        descriptor.writeUInt32LE(0x08074b50, 0);
        offset = 4;
      }
      descriptor.writeUInt32LE(entry.dataDescriptor.crc32 ?? crcValue, offset);
      descriptor.writeUInt32LE(entry.dataDescriptor.compressedSize ?? data.length, offset + 4);
      descriptor.writeUInt32LE(entry.dataDescriptor.uncompressedSize ?? data.length, offset + 8);
      localParts.push(descriptor);
      descriptorLength = descriptor.length;
    }

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(centralFlags, 8);
    central.writeUInt16LE(centralMethod, 10);
    central.writeUInt32LE(centralCrc32, 16);
    central.writeUInt32LE(centralCompressedSize, 20);
    central.writeUInt32LE(centralUncompressedSize, 24);
    central.writeUInt16LE(centralName.length, 28);
    central.writeUInt16LE(centralExtra.length, 30);
    central.writeUInt32LE(entry.centralLocalOffset ?? localOffset, 42);
    centralParts.push(central, centralName, centralExtra);
    localOffset += 30 + localName.length + localExtra.length + data.length + descriptorLength;
  }
  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, centralDir, eocd]);
}

function buildAesExtra(actualMethod = 8) {
  const extra = Buffer.alloc(11);
  extra.writeUInt16LE(0x9901, 0);
  extra.writeUInt16LE(7, 2);
  extra.writeUInt16LE(2, 4);
  extra.write("AE", 6, "ascii");
  extra.writeUInt8(3, 8);
  extra.writeUInt16LE(actualMethod, 9);
  return extra;
}

function hasSqlite3Cli() {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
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
    assert.ok(args.includes("--set-gtid-purged=OFF"));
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
    assert.equal(mariadbNoVerify.includes("--set-gtid-purged=OFF"), false);
  });

  it("MySQL表引擎检查复用与备份相同的TLS参数", () => {
    const config = {
      type: "mysql" as const,
      host: "db.local",
      port: 3306,
      username: "backup",
      database: "certd",
    };
    const ssl = {
      enabled: true,
      rejectUnauthorized: true,
      verifyIdentity: true,
      ca: "/certs/ca.pem",
      cert: "/certs/client.pem",
      key: "/certs/client.key",
    };
    const queryArgs = buildMysqlEngineCheckArgs({
      config,
      credentialsFile: "/tmp/client.cnf",
      flavor: "mysql",
      ssl,
      query: "SELECT 1",
    });
    assert.equal(queryArgs[0], "--defaults-file=/tmp/client.cnf");
    assert.ok(queryArgs.includes("--protocol=TCP"));
    assert.ok(queryArgs.includes("--host=db.local"));
    assert.ok(queryArgs.includes("--user=backup"));
    assert.ok(queryArgs.includes("--ssl-mode=VERIFY_IDENTITY"));
    assert.ok(queryArgs.includes("--ssl-ca=/certs/ca.pem"));
    assert.ok(queryArgs.includes("--ssl-cert=/certs/client.pem"));
    assert.ok(queryArgs.includes("--ssl-key=/certs/client.key"));
    assert.ok(queryArgs.includes("--database=certd"));

    const mariadbArgs = buildMysqlEngineCheckArgs({
      config: { ...config, type: "mariadb" },
      credentialsFile: "/tmp/client.cnf",
      flavor: "mariadb",
      ssl: { enabled: true, rejectUnauthorized: false, verifyIdentity: false },
      query: "SELECT 1",
    });
    assert.ok(mariadbArgs.includes("--ssl"));
    assert.ok(mariadbArgs.includes("--skip-ssl-verify-server-cert"));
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

  it("pg_dump 17/18 导出的旧版PG备份会移除不兼容的transaction_timeout设置", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-pg-sanitize-test-"));
    try {
      const pg14Path = path.join(tempDir, "pg14.sql");
      await fs.promises.writeFile(
        pg14Path,
        "-- PostgreSQL database dump\n-- Dumped from database version 14.25\n-- Dumped by pg_dump version 18.7\n\nSET statement_timeout = 0;\nSET transaction_timeout = 0;\nSET client_encoding = 'UTF8';\n\nCOPY t (id) FROM stdin;\n1\n\\.\n"
      );
      assert.equal(await rewritePgDumpForRestore(pg14Path, tempDir), true);
      const rewritten = await fs.promises.readFile(pg14Path, "utf8");
      assert.equal(rewritten.includes("SET transaction_timeout = 0;"), false);
      assert.ok(rewritten.includes("SET statement_timeout = 0;"));
      assert.ok(rewritten.includes("COPY t (id) FROM stdin;"));

      const pg18Path = path.join(tempDir, "pg18.sql");
      const pg18Content = "-- PostgreSQL database dump\n-- Dumped from database version 18.3\n\nSET transaction_timeout = 0;\n";
      await fs.promises.writeFile(pg18Path, pg18Content);
      assert.equal(await rewritePgDumpForRestore(pg18Path, tempDir), false);
      assert.equal(await fs.promises.readFile(pg18Path, "utf8"), pg18Content);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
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
      const defaultVerifySsl = await resolveSslConfig({ rejectUnauthorized: true }, tempDir);
      assert.equal(defaultVerifySsl.verifyIdentity, true);
      const explicitNoVerify = await resolveSslConfig({ rejectUnauthorized: true, verifyIdentity: false }, tempDir);
      assert.equal(explicitNoVerify.verifyIdentity, false);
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

  it("子进程超时会终止整个进程树（POSIX）", async () => {
    if (process.platform === "win32") {
      return;
    }
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-tree-test-"));
    try {
      const pidFile = path.join(tempDir, "grandchild.pid");
      const script =
        "const {spawn}=require('child_process'); const fs=require('fs'); " +
        "const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); " +
        "fs.writeFileSync(process.argv[1], String(c.pid)); setInterval(()=>{},1000);";
      await assert.rejects(
        () =>
          runProcess({
            cmd: process.execPath,
            args: ["-e", script, pidFile],
            env: buildIsolatedEnv(),
            logger,
            timeoutMs: 200,
          }),
        /执行超时/
      );
      const grandchildPid = Number(await fs.promises.readFile(pidFile, "utf8"));
      assert.ok(grandchildPid > 0);
      let alive = true;
      for (let i = 0; i < 30; i++) {
        try {
          process.kill(grandchildPid, 0);
          await new Promise(resolve => setTimeout(resolve, 50));
        } catch (e) {
          alive = false;
          break;
        }
      }
      assert.equal(alive, false, "grandchild process should be terminated with process group");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("父进程先退出时仍会清理忽略SIGTERM的残留子进程", async () => {
    if (process.platform === "win32") {
      return;
    }
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-tree-residual-test-"));
    try {
      const pidFile = path.join(tempDir, "grandchild.pid");
      const script =
        "const {spawn}=require('child_process'); const fs=require('fs'); " +
        "const c=spawn(process.execPath,['-e',\"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)\"],{stdio:'ignore'}); " +
        "fs.writeFileSync(process.argv[1], String(c.pid)); setTimeout(()=>process.exit(0),20);";
      await runProcess({
        cmd: process.execPath,
        args: ["-e", script, pidFile],
        env: buildIsolatedEnv(),
        logger,
        timeoutMs: 5000,
        killGraceMs: 150,
      });
      const grandchildPid = Number(await fs.promises.readFile(pidFile, "utf8"));
      assert.ok(grandchildPid > 0);
      let alive = true;
      for (let i = 0; i < 40; i++) {
        try {
          process.kill(grandchildPid, 0);
          await new Promise(resolve => setTimeout(resolve, 25));
        } catch (e) {
          alive = false;
          break;
        }
      }
      assert.equal(alive, false, "residual grandchild should be killed after parent exits");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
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

  it("RSA公钥加密/私钥解密使用混合认证加密，能检测错误私钥与密文篡改", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-enc-test-"));
    try {
      const inputPath = path.join(tempDir, "backup.zip");
      const outputPath = path.join(tempDir, "backup.zip.enc");
      const decryptedPath = path.join(tempDir, "decrypted.zip");
      const plaintext = "zip-content-密码";
      await fs.promises.writeFile(inputPath, plaintext);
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
      const result = await encryptBackupArchive({
        inputPath,
        outputPath,
        publicKey: keyPair.publicKey,
        logger,
      });
      assert.equal(result.algorithm, "rsa-oaep-sha256+aes-256-gcm");
      assert.ok(result.size > 0);
      assert.match(result.sha256, /^[0-9a-f]{64}$/);
      const encryptedContent = await fs.promises.readFile(outputPath);
      assert.equal(encryptedContent.subarray(0, 8).toString(), "CDBKKEY1");
      assert.equal(encryptedContent.toString("utf8").includes("zip-content"), false);

      await decryptBackupArchive({
        inputPath: outputPath,
        outputPath: decryptedPath,
        privateKey: keyPair.privateKey,
      });
      assert.equal(await fs.promises.readFile(decryptedPath, "utf8"), plaintext);
      const decryptedStat = await fs.promises.stat(decryptedPath);
      assert.equal(decryptedStat.mode & 0o777, 0o600);

      const wrongOut = path.join(tempDir, "wrong-out.zip");
      await assert.rejects(
        () =>
          decryptBackupArchive({
            inputPath: outputPath,
            outputPath: wrongOut,
            privateKey: otherKeyPair.privateKey,
          }),
        /备份文件解密失败/
      );
      assert.equal(fs.existsSync(wrongOut), false);

      const tamperedPath = path.join(tempDir, "tampered.enc");
      const tampered = Buffer.from(encryptedContent);
      tampered[tampered.length - 20] ^= 0xff;
      await fs.promises.writeFile(tamperedPath, tampered);
      await assert.rejects(
        () =>
          decryptBackupArchive({
            inputPath: tamperedPath,
            outputPath: wrongOut,
            privateKey: keyPair.privateKey,
          }),
        /备份文件解密失败/
      );
      assert.equal(fs.existsSync(wrongOut), false);

      const truncatedPath = path.join(tempDir, "truncated.enc");
      await fs.promises.writeFile(truncatedPath, encryptedContent.subarray(0, encryptedContent.length - 1));
      await assert.rejects(
        () =>
          decryptBackupArchive({
            inputPath: truncatedPath,
            outputPath: wrongOut,
            privateKey: keyPair.privateKey,
          }),
        /备份文件解密失败|长度无效|已截断/
      );

      await assert.rejects(
        () => encryptBackupArchive({ inputPath, outputPath: path.join(tempDir, "bad.enc"), publicKey: "invalid-key", logger }),
        /RSA公钥/
      );

      const existingOut = path.join(tempDir, "existing.zip");
      await fs.promises.writeFile(existingOut, "keep-existing");
      await assert.rejects(
        () =>
          decryptBackupArchive({
            inputPath: outputPath,
            outputPath: existingOut,
            privateKey: keyPair.privateKey,
          }),
        /输出文件已存在/
      );
      assert.equal(await fs.promises.readFile(existingOut, "utf8"), "keep-existing");
      await decryptBackupArchive({
        inputPath: outputPath,
        outputPath: existingOut,
        privateKey: keyPair.privateKey,
        overwrite: true,
      });
      assert.equal(await fs.promises.readFile(existingOut, "utf8"), plaintext);

      const samePath = path.join(tempDir, "same.enc");
      await fs.promises.copyFile(outputPath, samePath);
      const sameOriginal = await fs.promises.readFile(samePath);
      await assert.rejects(
        () =>
          decryptBackupArchive({
            inputPath: samePath,
            outputPath: samePath,
            privateKey: keyPair.privateKey,
            overwrite: true,
          }),
        /不能相同/
      );
      assert.equal((await fs.promises.readFile(samePath)).equals(sameOriginal), true);

      const privateKeyFile = path.join(tempDir, "private.pem");
      await fs.promises.writeFile(privateKeyFile, keyPair.privateKey, { mode: 0o600 });
      const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../../scripts/decrypt-db-backup.mjs");
      const scriptOut = path.join(tempDir, "script-decrypted.zip");
      execFileSync(process.execPath, [scriptPath, "--input", outputPath, "--output", scriptOut, "--private-key-file", privateKeyFile]);
      assert.equal(await fs.promises.readFile(scriptOut, "utf8"), plaintext);
      assert.throws(() =>
        execFileSync(process.execPath, [scriptPath, "--input", outputPath, "--output", scriptOut, "--private-key-file", privateKeyFile], {
          stdio: "ignore",
        })
      );
      assert.equal(await fs.promises.readFile(scriptOut, "utf8"), plaintext);
      execFileSync(process.execPath, [
        scriptPath,
        "--input",
        outputPath,
        "--output",
        scriptOut,
        "--private-key-file",
        privateKeyFile,
        "--overwrite",
      ]);
      assert.equal(await fs.promises.readFile(scriptOut, "utf8"), plaintext);
      assert.throws(
        () =>
          execFileSync(process.execPath, [scriptPath, "--input", outputPath, "--output", path.join(tempDir, "raw-key.zip"), "--private-key", keyPair.privateKey], {
            stdio: "ignore",
          }),
        "命令行直接传递私钥必须被拒绝"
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
            pgDumpPath: path.join(tempDir, "missing-pg_dump"),
            logger,
          }),
        /配置的pg_dump路径不存在或不可执行/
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
        signingKey: createBackupSigningKey(),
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
      const uploadFolder = archive.manifest.files.map(file => file.name).find(name => /^upload-\d{8}\//.test(name))?.split("/")[0];
      assert.ok(uploadFolder, "上传文件应放在 upload-yyyymmdd 目录下");
      assert.ok(entries.includes(`${uploadFolder}/private/a.txt`));
      assert.ok(entries.includes(`${uploadFolder}/root.txt`));
      assert.equal(entries.includes(`${uploadFolder}/outside-link.txt`), false);
      assert.equal(await zip.files[`${uploadFolder}/private/a.txt`].async("string"), "upload-a");
      const manifestJson = JSON.parse(await zip.files["manifest.json"].async("string"));
      assert.deepEqual(manifestJson, archive.manifest);
      const zipStat = await fs.promises.stat(zipPath);
      assert.equal(zipStat.mode & 0o777, 0o600);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("归档完成后执行完整ZIP条目校验，损坏或manifest不一致会被拒绝", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-verify-zip-test-"));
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
        signingKey: createBackupSigningKey(),
        logger,
      });
      const verified = await verifyBackupZip(zipPath);
      assert.deepEqual(verified, archive.manifest);

      const corruptPath = path.join(tempDir, "corrupt.zip");
      const zipBuffer = await fs.promises.readFile(zipPath);
      const corrupt = Buffer.from(zipBuffer);
      corrupt[Math.floor(corrupt.length / 2)] ^= 0xff;
      await fs.promises.writeFile(corruptPath, corrupt);
      await assert.rejects(() => verifyBackupZip(corruptPath));

      const badManifestPath = path.join(tempDir, "bad-manifest.zip");
      const badZip = new JSZip();
      badZip.file("db_backup_test_mysql.sql", "tampered");
      badZip.file(
        "manifest.json",
        JSON.stringify({
          format_version: 1,
          database_type: "mysql",
          created_at: new Date().toISOString(),
          files: [{ name: "db_backup_test_mysql.sql", size: 9, sha256: "0".repeat(64) }],
        })
      );
      await fs.promises.writeFile(badManifestPath, await badZip.generateAsync({ type: "nodebuffer" }));
      await assert.rejects(() => verifyBackupZip(badManifestPath), /manifest校验不一致/);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("ZIP密码模式生成WinZip AES-256加密ZIP，可验证和提取且兼容标准7-Zip", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-aes-zip-test-"));
    try {
      const dumpPath = path.join(tempDir, "db_backup_test_mysql.sql");
      const dumpContent = "dump-data-中文";
      await fs.promises.writeFile(dumpPath, dumpContent);
      const uploadDir = path.join(tempDir, "upload-root");
      await fs.promises.mkdir(uploadDir, { recursive: true });
      await fs.promises.writeFile(path.join(uploadDir, "a.txt"), "upload-a");
      const zipPath = path.join(tempDir, "backup.zip");
      const password = "zip-pass:中文!";
      const archive = await createBackupArchive({
        dumpPath,
        dumpFilename: "db_backup_test_mysql.sql",
        dbType: "mysql",
        outputZipPath: zipPath,
        uploadDir,
        withUpload: true,
        zipPassword: password,
        signingKey: createBackupSigningKey(),
        logger,
      });
      const verified = await verifyBackupZip(zipPath, { password });
      assert.deepEqual(verified, archive.manifest);
      const extracted = await extractBackupZipEntry(zipPath, "db_backup_test_mysql.sql", { password });
      assert.equal(extracted.data.toString("utf8"), dumpContent);
      assert.equal(extracted.sha256, archive.manifest.files.find(file => file.name === "db_backup_test_mysql.sql")?.sha256);
      const uploadEntry = archive.manifest.files.find(file => /^upload-\d{8}\/a\.txt$/.test(file.name));
      assert.ok(uploadEntry, "上传文件应放在 upload-yyyymmdd 目录下");
      const uploadExtracted = await extractBackupZipEntry(zipPath, uploadEntry.name, { password });
      assert.equal(uploadExtracted.data.toString("utf8"), "upload-a");

      await assert.rejects(() => verifyBackupZip(zipPath, { password: "wrong-password" }), /密码错误|认证失败/);
      await assert.rejects(() => verifyBackupZip(zipPath), /请提供ZIP密码/);

      const tamperedPath = path.join(tempDir, "tampered.zip");
      const tampered = Buffer.from(await fs.promises.readFile(zipPath));
      tampered[Math.min(80, tampered.length - 1)] ^= 0xff;
      await fs.promises.writeFile(tamperedPath, tampered);
      await assert.rejects(() => verifyBackupZip(tamperedPath, { password }), /密码错误|认证失败|损坏|校验失败/);

      const stat = await fs.promises.stat(zipPath);
      assert.equal(stat.mode & 0o777, 0o600);

      if (execFileSync("which", ["7z"], { stdio: "pipe" }).length > 0) {
        const testOut = execFileSync("7z", ["t", `-p${password}`, zipPath]).toString();
        assert.match(testOut, /Everything is Ok/);
        const sevenZipDump = execFileSync("7z", ["x", "-so", `-p${password}`, zipPath, "db_backup_test_mysql.sql"]).toString("utf8");
        assert.equal(sevenZipDump, dumpContent);
      }
    } catch (e) {
      if ((e as any)?.status === 1 && String((e as any)?.message || "").includes("which")) {
        // 没有7z时跳过外部兼容验证
      } else {
        throw e;
      }
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("拒绝不安全的ZIP条目路径和Windows保留文件名，验证端同样拒绝路径穿越", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-path-test-"));
    try {
      const dumpPath = path.join(tempDir, "db_backup_test_mysql.sql");
      await fs.promises.writeFile(dumpPath, "dump-data");
      const signingKey = createBackupSigningKey();
      for (const badName of ["bad\\name.txt", "CON", "bad."]) {
        const uploadDir = path.join(tempDir, `upload-${badName.replaceAll(/[^A-Za-z0-9]/g, "_")}`);
        await fs.promises.mkdir(uploadDir, { recursive: true });
        await fs.promises.writeFile(path.join(uploadDir, badName), "x");
        await assert.rejects(
          () =>
            createBackupArchive({
              dumpPath,
              dumpFilename: "db_backup_test_mysql.sql",
              dbType: "mysql",
              outputZipPath: path.join(tempDir, "bad.zip"),
              uploadDir,
              withUpload: true,
              signingKey,
              logger,
            }),
          /不安全的ZIP条目路径/
        );
      }

      const badZipPath = path.join(tempDir, "traversal.zip");
      const badZip = new JSZip();
      badZip.file("../evil.txt", "evil");
      badZip.file(
        "manifest.json",
        JSON.stringify({
          format_version: 1,
          database_type: "mysql",
          created_at: new Date().toISOString(),
          files: [{ name: "../evil.txt", size: 4, sha256: crypto.createHash("sha256").update("evil").digest("hex") }],
        })
      );
      await fs.promises.writeFile(badZipPath, await badZip.generateAsync({ type: "nodebuffer" }));
      await assert.rejects(() => verifyBackupZip(badZipPath), /不安全的ZIP条目路径/);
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

  it("ZIP校验与解压强制执行条目数、单文件、总大小和压缩比限制", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-zip-limits-test-"));
    try {
      const dumpPath = path.join(tempDir, "dump.sql");
      await fs.promises.writeFile(dumpPath, crypto.randomBytes(2 * 1024 * 1024));
      const zipPath = path.join(tempDir, "backup.zip");
      await createBackupArchive({
        dumpPath,
        dumpFilename: "dump.sql",
        dbType: "mysql",
        outputZipPath: zipPath,
        withUpload: false,
        signingKey: createBackupSigningKey(),
        logger,
      });
      await assert.rejects(() => verifyBackupZip(zipPath, { limits: { maxEntries: 1 } }), /条目数量超过限制/);
      await assert.rejects(() => verifyBackupZip(zipPath, { limits: { maxEntryUncompressedBytes: 1024 } }), /条目解压后大小超过限制/);
      await assert.rejects(() => verifyBackupZip(zipPath, { limits: { maxTotalUncompressedBytes: 1024 * 1024 } }), /解压总大小超过限制/);
      await assert.rejects(() => verifyBackupZip(zipPath, { limits: { maxCompressionRatio: 0.9 } }), /压缩比异常/);
      await assert.rejects(
        () => extractBackupZipEntryToFile(zipPath, "dump.sql", path.join(tempDir, "out.sql"), { limits: { maxEntryUncompressedBytes: 1024 } }),
        /条目解压后大小超过限制/
      );
      assert.equal(fs.existsSync(path.join(tempDir, "out.sql")), false);
      assert.equal((await verifyBackupZip(zipPath)).database_type, "mysql");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
  it("公钥加载拒绝私钥与私钥文件路径，签名规范化保留__proto__键", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-key-hardening-test-"));
    try {
      const pair = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      assert.throws(() => loadBackupPublicKey(pair.privateKey), /只能提供公钥/);
      const privatePath = path.join(tempDir, "private.pem");
      await fs.promises.writeFile(privatePath, pair.privateKey);
      assert.throws(() => loadBackupPublicKey(privatePath), /只能提供公钥/);
      const inputPath = path.join(tempDir, "same-path.zip");
      await fs.promises.writeFile(inputPath, "original-data");
      await assert.rejects(() => encryptBackupArchive({ inputPath, outputPath: inputPath, publicKey: pair.publicKey }), /输入路径和输出路径不能相同/);
      assert.equal(await fs.promises.readFile(inputPath, "utf8"), "original-data");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
    const parsed = JSON.parse('{"format_version":1,"__proto__":{"polluted":true}}');
    const canonical = canonicalizeManifestForSigning(parsed);
    assert.ok(canonical.includes('"__proto__"'));
    assert.equal(({} as any).polluted, undefined);
  });

  it("ZIP校验拒绝重复manifest.json以及本地文件头与中央目录不一致", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-zip-consistency-test-"));
    const manifest = JSON.stringify({ format_version: 1, database_type: "mysql", created_at: new Date().toISOString(), files: [] });
    try {
      const validPath = path.join(tempDir, "valid-raw.zip");
      await fs.promises.writeFile(validPath, buildStoredZip([{ name: "manifest.json", data: manifest }]));
      assert.equal((await readBackupZipManifest(validPath)).format_version, 1);

      const duplicatePath = path.join(tempDir, "duplicate-manifest.zip");
      await fs.promises.writeFile(duplicatePath, buildStoredZip([{ name: "manifest.json", data: manifest }, { name: "manifest.json", data: manifest }]));
      await assert.rejects(() => readBackupZipManifest(duplicatePath), /必须且只能包含一个manifest\.json/);
      await assert.rejects(() => verifyBackupZip(duplicatePath), /必须且只能包含一个manifest\.json/);

      const nameMismatchPath = path.join(tempDir, "local-name-mismatch.zip");
      await fs.promises.writeFile(nameMismatchPath, buildStoredZip([{ name: "manifest.json", localName: "other.json", data: manifest }]));
      await assert.rejects(() => readBackupZipManifest(nameMismatchPath), /本地文件头文件名与中央目录不一致/);

      const methodMismatchPath = path.join(tempDir, "local-method-mismatch.zip");
      await fs.promises.writeFile(methodMismatchPath, buildStoredZip([{ name: "manifest.json", localMethod: 8, centralMethod: 0, data: manifest }]));
      await assert.rejects(() => readBackupZipManifest(methodMismatchPath), /本地文件头压缩方式与中央目录不一致/);

      const flagMismatchPath = path.join(tempDir, "local-flag-mismatch.zip");
      await fs.promises.writeFile(flagMismatchPath, buildStoredZip([{ name: "manifest.json", localFlags: 0x0800, centralFlags: 0, data: manifest }]));
      await assert.rejects(() => readBackupZipManifest(flagMismatchPath), /本地文件头标志位与中央目录不一致/);

      const crcMismatchPath = path.join(tempDir, "local-crc-mismatch.zip");
      await fs.promises.writeFile(crcMismatchPath, buildStoredZip([{ name: "manifest.json", localCrc32: 12345, data: manifest }]));
      await assert.rejects(() => readBackupZipManifest(crcMismatchPath), /CRC或文件大小不一致/);

      const sizeMismatchPath = path.join(tempDir, "local-size-mismatch.zip");
      await fs.promises.writeFile(sizeMismatchPath, buildStoredZip([{ name: "manifest.json", localUncompressedSize: 1, data: manifest }]));
      await assert.rejects(() => readBackupZipManifest(sizeMismatchPath), /CRC或文件大小不一致/);

      const dataDescriptorPath = path.join(tempDir, "valid-data-descriptor.zip");
      await fs.promises.writeFile(dataDescriptorPath, buildStoredZip([{ name: "manifest.json", data: manifest, dataDescriptor: { withSignature: true } }]));
      assert.equal((await readBackupZipManifest(dataDescriptorPath)).format_version, 1);

      const dataDescriptorUnsignedPath = path.join(tempDir, "valid-data-descriptor-unsigned.zip");
      await fs.promises.writeFile(dataDescriptorUnsignedPath, buildStoredZip([{ name: "manifest.json", data: manifest, dataDescriptor: { withSignature: false } }]));
      assert.equal((await readBackupZipManifest(dataDescriptorUnsignedPath)).format_version, 1);

      const dataDescriptorMismatchPath = path.join(tempDir, "bad-data-descriptor.zip");
      await fs.promises.writeFile(dataDescriptorMismatchPath, buildStoredZip([{ name: "manifest.json", data: manifest, dataDescriptor: { crc32: 12345 } }]));
      await assert.rejects(() => readBackupZipManifest(dataDescriptorMismatchPath), /Data Descriptor与中央目录/);

      const aesMismatchPath = path.join(tempDir, "aes-extra-mismatch.zip");
      await fs.promises.writeFile(
        aesMismatchPath,
        buildStoredZip([
          {
            name: "manifest.json",
            data: manifest,
            localMethod: 99,
            centralMethod: 99,
            localExtra: buildAesExtra(8),
            centralExtra: buildAesExtra(0),
          },
        ])
      );
      await assert.rejects(() => readBackupZipManifest(aesMismatchPath), /AES加密扩展信息不一致|本地文件头压缩方式与中央目录不一致/);

      const duplicateEntryPath = path.join(tempDir, "duplicate-entry.zip");
      await fs.promises.writeFile(
        duplicateEntryPath,
        buildStoredZip([
          { name: "manifest.json", data: manifest },
          { name: "dump.sqlite", data: "a" },
          { name: "dump.sqlite", data: "b" },
        ])
      );
      await assert.rejects(() => readBackupZipManifest(duplicateEntryPath), /包含重复条目/);

      const overlapEntryPath = path.join(tempDir, "overlap-entry.zip");
      await fs.promises.writeFile(
        overlapEntryPath,
        buildStoredZip([
          { name: "manifest.json", data: manifest },
          { name: "dump.sqlite", data: "b", centralLocalOffset: 0 },
        ])
      );
      await assert.rejects(() => readBackupZipManifest(overlapEntryPath), /数据区重叠|本地文件头文件名与中央目录不一致/);

      const aesMissingLocalExtraPath = path.join(tempDir, "aes-extra-missing-local.zip");
      await fs.promises.writeFile(
        aesMissingLocalExtraPath,
        buildStoredZip([
          {
            name: "manifest.json",
            data: manifest,
            localMethod: 99,
            centralMethod: 99,
            centralExtra: buildAesExtra(8),
          },
        ])
      );
      await assert.rejects(() => readBackupZipManifest(aesMissingLocalExtraPath), /AES加密扩展信息不一致|本地文件头压缩方式与中央目录不一致/);

      const centralOverlapPath = path.join(tempDir, "central-overlap-eocd.zip");
      const validCentralZip = buildStoredZip([{ name: "manifest.json", data: manifest }]);
      const patchedCentralOverlap = Buffer.from(validCentralZip);
      const eocdOffset = patchedCentralOverlap.length - 22;
      patchedCentralOverlap.writeUInt32LE(patchedCentralOverlap.readUInt32LE(eocdOffset + 12) + 8, eocdOffset + 12);
      await fs.promises.writeFile(centralOverlapPath, patchedCentralOverlap);
      await assert.rejects(() => readBackupZipManifest(centralOverlapPath), /中央目录与目录结束记录重叠/);

      const localIntrudesCentralPath = path.join(tempDir, "local-intrudes-central.zip");
      await fs.promises.writeFile(
        localIntrudesCentralPath,
        buildStoredZip([
          { name: "manifest.json", data: manifest },
          { name: "dump.sqlite", data: "b", centralCompressedSize: 999999 },
        ])
      );
      await assert.rejects(() => readBackupZipManifest(localIntrudesCentralPath), /本地文件数据区侵入中央目录区域|CRC或文件大小不一致/);

      const localHeaderIntrudesCentralPath = path.join(tempDir, "local-header-intrudes-central.zip");
      const validForHeader = buildStoredZip([{ name: "manifest.json", data: manifest }]);
      const centralOffset = validForHeader.readUInt32LE(validForHeader.length - 22 + 16);
      const patchedHeader = Buffer.from(validForHeader);
      patchedHeader.writeUInt32LE(centralOffset - 20, patchedHeader.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 42);
      await fs.promises.writeFile(localHeaderIntrudesCentralPath, patchedHeader);
      await assert.rejects(() => readBackupZipManifest(localHeaderIntrudesCentralPath), /本地文件头侵入中央目录区域|归档结构存在歧义|prepended data/);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("数据库类型兼容校验仅允许mysql/mariadb互认，拒绝交叉数据库恢复", async () => {
    assert.equal(isCompatibleDatabaseType("mysql", "mariadb"), true);
    assert.equal(isCompatibleDatabaseType("mariadb", "mysql"), true);
    assert.equal(isCompatibleDatabaseType("mysql", "postgres"), false);
    assert.equal(isCompatibleDatabaseType("postgres", "mysql"), false);
    assert.equal(isCompatibleDatabaseType("sqlite", "mysql"), false);
    assert.equal(isCompatibleDatabaseType("postgres", "sqlite"), false);
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-cross-db-test-"));
    try {
      const dumpPath = path.join(tempDir, "backup.sql");
      await fs.promises.writeFile(dumpPath, "-- mysql dump\nSELECT 1;\n");
      const zipPath = path.join(tempDir, "mysql-backup.zip");
      const signingKey = createBackupSigningKey();
      await createBackupArchive({
        dumpPath,
        dumpFilename: "Certd_db_backup_MySQL.sql",
        dbType: "mysql",
        outputZipPath: zipPath,
        withUpload: false,
        signingKey,
        logger,
      });
      await assert.rejects(
        () =>
          restoreDatabaseFromBackup({
            acceptInstanceMismatchRisk: true,
            filePath: zipPath,
            config: { type: "postgres", host: "pg.local", port: 5432, username: "postgres", password: "secret", database: "certd" },
            trustedSigningPublicKeys: [signingKey.publicKeyPem],
            logger,
          }),
        /备份数据库类型\(mysql\)与当前数据库类型\(postgres\)不一致，无法恢复/
      );
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("列表ZIP加密检测受归档大小与中央目录限制约束", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-zip-inspect-limit-test-"));
    const manifest = JSON.stringify({ format_version: 1, database_type: "sqlite", created_at: new Date().toISOString(), files: [] });
    const zipPath = path.join(tempDir, "inspect.zip");
    await fs.promises.writeFile(zipPath, buildStoredZip([{ name: "manifest.json", data: manifest }]));
    const oldCentral = process.env.CERTD_BACKUP_ZIP_MAX_CENTRAL_DIR_BYTES;
    const oldArchive = process.env.CERTD_BACKUP_ZIP_MAX_ARCHIVE_BYTES;
    try {
      assert.equal(await inspectBackupZipEncryption(zipPath), "plain");
      process.env.CERTD_BACKUP_ZIP_MAX_CENTRAL_DIR_BYTES = "20";
      await assert.rejects(() => inspectBackupZipEncryption(zipPath), /中央目录过大/);
      process.env.CERTD_BACKUP_ZIP_MAX_CENTRAL_DIR_BYTES = oldCentral ?? "";
      process.env.CERTD_BACKUP_ZIP_MAX_ARCHIVE_BYTES = "10";
      await assert.rejects(() => inspectBackupZipEncryption(zipPath), /文件大小超过限制/);
    } finally {
      if (oldCentral === undefined) delete process.env.CERTD_BACKUP_ZIP_MAX_CENTRAL_DIR_BYTES;
      else process.env.CERTD_BACKUP_ZIP_MAX_CENTRAL_DIR_BYTES = oldCentral;
      if (oldArchive === undefined) delete process.env.CERTD_BACKUP_ZIP_MAX_ARCHIVE_BYTES;
      else process.env.CERTD_BACKUP_ZIP_MAX_ARCHIVE_BYTES = oldArchive;
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});
