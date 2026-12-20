import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  buildDatabaseSummaryQuery,
  collectDatabaseSummary,
  createBackupArchive,
  createBackupSigningKey,
  createDatabaseDump,
  emptyDatabaseSummary,
  parseDatabaseSummaryColumns,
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

function buildSummarySqliteDb(dbPath: string, opts: { now: number }) {
  const now = opts.now;
  const expiring = now + 10 * 24 * 3600 * 1000;
  const later = now + 60 * 24 * 3600 * 1000;
  const sql = `
CREATE TABLE sys_settings(id INTEGER PRIMARY KEY, key TEXT, setting TEXT);
CREATE TABLE sys_user(id INTEGER PRIMARY KEY, status INTEGER);
CREATE TABLE cd_project(id INTEGER PRIMARY KEY, disabled INTEGER);
CREATE TABLE pi_pipeline(id INTEGER PRIMARY KEY, disabled INTEGER);
CREATE TABLE pi_history(id INTEGER PRIMARY KEY, status TEXT, end_time TEXT);
CREATE TABLE cd_cert_info(id INTEGER PRIMARY KEY, status TEXT, expires_time INTEGER);
INSERT INTO sys_settings VALUES (1, 'sys.public', '{"adminMode":"enterprise"}');
INSERT INTO sys_user VALUES (1, 1), (2, 1), (3, 0);
INSERT INTO cd_project VALUES (1, 0), (2, 1);
INSERT INTO pi_pipeline VALUES (1, 0), (2, 0), (3, 1);
INSERT INTO pi_history VALUES (1, 'success', '2026-12-19 10:00:00.000'), (2, 'error', '2026-12-19 11:00:00.000'), (3, 'success', '2026-12-18 09:30:00.000');
INSERT INTO cd_cert_info VALUES (1, 'active', ${expiring}), (2, 'active', ${later}), (3, 'inactive', ${expiring}), (4, 'revoked', ${expiring});
`;
  execFileSync("sqlite3", [dbPath, sql]);
}

describe("database backup summary", () => {
  it("解析数据库摘要列并兼容NULL、非法值与adminMode", () => {
    const parsed = parseDatabaseSummaryColumns("postgres", [
      "PostgreSQL 18.7 on x86_64-pc-linux-musl, compiled by gcc 15.2.0, 64-bit",
      '{"adminMode":"enterprise"}',
      "5",
      "4",
      "2",
      "1",
      "10",
      "8",
      "1766128800000",
      "20",
      "15",
      "3",
      "2",
      "4",
    ]);
    assert.equal(parsed.database_version, "PostgreSQL 18.7");
    assert.equal(parsed.admin_mode, "enterprise");
    assert.equal(parsed.user_count, 5);
    assert.equal(parsed.user_enabled_count, 4);
    assert.equal(parsed.project_count, 2);
    assert.equal(parsed.project_enabled_count, 1);
    assert.equal(parsed.pipeline_count, 10);
    assert.equal(parsed.pipeline_enabled_count, 8);
    assert.equal(parsed.last_pipeline_success_time, new Date(1766128800000).toISOString());
    assert.equal(parsed.cert_count, 20);
    assert.equal(parsed.cert_active_count, 15);
    assert.equal(parsed.cert_inactive_count, 3);
    assert.equal(parsed.cert_revoked_count, 2);
    assert.equal(parsed.cert_expiring_30d_count, 4);

    const empty = parseDatabaseSummaryColumns("mysql", ["8.4.13", "NULL", "NULL", "NULL", "NULL", "NULL", "NULL", "NULL", "-1", "NULL", "NULL", "NULL", "NULL", "NULL"]);
    assert.deepEqual(empty, { ...emptyDatabaseSummary(), database_version: "8.4.13" });
    const saas = parseDatabaseSummaryColumns("sqlite", ["3.46.1", "not-json", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0"]);
    assert.equal(saas.admin_mode, "saas");
    assert.equal(saas.last_pipeline_success_time, null);
  });

  it("三种数据库摘要SQL包含实际系统统计与运行模式来源", () => {
    const now = 1766128800000;
    for (const type of ["sqlite", "mysql", "mariadb", "postgres"] as const) {
      const query = buildDatabaseSummaryQuery(type, now);
      assert.match(query, /FROM sys_settings WHERE `?key`? = 'sys\.public'/);
      assert.match(query, /FROM sys_user/);
      assert.match(query, /FROM cd_project/);
      assert.match(query, /FROM pi_pipeline/);
      assert.match(query, /FROM pi_history WHERE status = 'success'/);
      assert.match(query, /FROM cd_cert_info/);
      assert.match(query, /cert_expiring_30d_count/);
    }
  });

  const sqliteIt = hasSqlite3Cli() ? it : it.skip;
  sqliteIt("SQLite从备份快照采集摘要并写入备份manifest", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-summary-sqlite-test-"));
    try {
      const dbPath = path.join(tempDir, "source.sqlite");
      const dumpPath = path.join(tempDir, "dump.sqlite");
      const now = Date.now();
      buildSummarySqliteDb(dbPath, { now });
      await createDatabaseDump({
        config: { type: "sqlite", database: dbPath },
        outputPath: dumpPath,
        tempDir,
        logger,
      });

      // 备份完成后再修改源库，摘要必须来自备份快照而不是变化后的源库
      execFileSync("sqlite3", [
        dbPath,
        `UPDATE sys_settings SET setting='{"adminMode":"saas"}'; INSERT INTO cd_cert_info VALUES (99, 'active', ${now + 86400000}); INSERT INTO sys_user VALUES (99, 1);`,
      ]);

      const summary = await collectDatabaseSummary({
        config: { type: "sqlite", database: dbPath },
        dumpPath,
        tempDir,
        logger,
      });
      assert.ok(summary.database_version?.startsWith("3."));
      assert.equal(summary.admin_mode, "enterprise");
      assert.equal(summary.user_count, 3);
      assert.equal(summary.user_enabled_count, 2);
      assert.equal(summary.project_count, 2);
      assert.equal(summary.project_enabled_count, 1);
      assert.equal(summary.pipeline_count, 3);
      assert.equal(summary.pipeline_enabled_count, 2);
      assert.equal(summary.last_pipeline_success_time, "2026-12-19T10:00:00.000Z");
      assert.equal(summary.cert_count, 4);
      assert.equal(summary.cert_active_count, 2);
      assert.equal(summary.cert_inactive_count, 1);
      assert.equal(summary.cert_revoked_count, 1);
      assert.equal(summary.cert_expiring_30d_count, 1);

      const zipPath = path.join(tempDir, "backup.zip");
      const archive = await createBackupArchive({
        dumpPath,
        dumpFilename: "Certd_db_backup_test_SQLite.sqlite",
        dbType: "sqlite",
        outputZipPath: zipPath,
        withUpload: false,
        databaseSummary: summary,
        certdVersion: "1.48.0",
        signingKey: createBackupSigningKey(),
        logger,
      });
      const verified = await verifyBackupZip(zipPath);
      assert.deepEqual(verified, archive.manifest);
      assert.deepEqual(verified.database_summary, summary);
      assert.equal(verified.certd_version, "1.48.0");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("MySQL摘要查询使用凭据文件且不把密码写入命令行", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-summary-mysql-test-"));
    const originalPath = process.env.PATH;
    try {
      const binDir = path.join(tempDir, "bin");
      await fs.promises.mkdir(binDir, { recursive: true });
      const argsLog = path.join(tempDir, "mysql-args.log");
      const script = `#!/bin/sh
case " $* " in
  *" --version "*) echo "mysql  Ver 9.1.0 for Linux on x86_64"; exit 0 ;;
esac
printf '%s\\n' "$@" > "${argsLog}"
printf '9.1.0\\t{"adminMode":"enterprise"}\\t3\\t2\\t2\\t1\\t3\\t2\\t1766128800000\\t4\\t2\\t1\\t1\\t1\\n'
`;
      const mysqlPath = path.join(binDir, "mysql");
      await fs.promises.writeFile(mysqlPath, script, { mode: 0o755 });
      process.env.PATH = `${binDir}:${originalPath}`;
      const summary = await collectDatabaseSummary({
        config: {
          type: "mysql",
          host: "db.local",
          port: 3306,
          username: "backup",
          password: "mysql-secret-pass",
          database: "certd",
        },
        tempDir,
        logger,
      });
      assert.equal(summary.database_version, "9.1.0");
      assert.equal(summary.admin_mode, "enterprise");
      assert.equal(summary.user_count, 3);
      assert.equal(summary.project_count, 2);
      assert.equal(summary.pipeline_count, 3);
      assert.equal(summary.last_pipeline_success_time, new Date(1766128800000).toISOString());
      assert.equal(summary.cert_count, 4);
      const argsText = await fs.promises.readFile(argsLog, "utf8");
      assert.ok(argsText.includes("--defaults-file="));
      assert.ok(argsText.includes("--batch"));
      assert.ok(argsText.includes("--database=certd"));
      assert.equal(argsText.includes("mysql-secret-pass"), false);
    } finally {
      process.env.PATH = originalPath;
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("PostgreSQL摘要查询复用psql与pgpass且正确解析输出", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-summary-pg-test-"));
    try {
      const binDir = path.join(tempDir, "bin");
      await fs.promises.mkdir(binDir, { recursive: true });
      const argsLog = path.join(tempDir, "psql-args.log");
      const pgDumpPath = path.join(binDir, "pg_dump");
      await fs.promises.writeFile(pgDumpPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const psqlScript = `#!/bin/sh
printf '%s\\n' "$@" > "${argsLog}"
printf 'PostgreSQL 18.7 on x86_64-pc-linux-musl, compiled by gcc 15.2.0, 64-bit\\t{"adminMode":"saas"}\\t5\\t4\\t2\\t1\\t10\\t8\\t1766128800000\\t20\\t15\\t3\\t2\\t4\\n'
`;
      await fs.promises.writeFile(path.join(binDir, "psql"), psqlScript, { mode: 0o755 });
      const summary = await collectDatabaseSummary({
        config: {
          type: "postgres",
          host: "pg.local",
          port: 5432,
          username: "backup",
          password: "pg-secret-pass",
          database: "certd",
        },
        tempDir,
        pgDumpPath,
        logger,
      });
      assert.equal(summary.database_version, "PostgreSQL 18.7");
      assert.equal(summary.admin_mode, "saas");
      assert.equal(summary.user_count, 5);
      assert.equal(summary.project_enabled_count, 1);
      assert.equal(summary.pipeline_enabled_count, 8);
      assert.equal(summary.cert_expiring_30d_count, 4);
      const argsText = await fs.promises.readFile(argsLog, "utf8");
      assert.ok(argsText.includes("--host=pg.local"));
      assert.ok(argsText.includes("--username=backup"));
      assert.ok(argsText.includes("--dbname=certd"));
      assert.ok(argsText.includes("ON_ERROR_STOP=1"));
      assert.equal(argsText.includes("pg-secret-pass"), false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("摘要采集失败时返回空摘要并记录告警，不阻断备份", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-summary-fail-test-"));
    const originalPath = process.env.PATH;
    const warnings: string[] = [];
    try {
      process.env.PATH = "";
      const summary = await collectDatabaseSummary({
        config: { type: "mysql", database: "certd" },
        tempDir,
        logger: {
          info() {},
          error() {},
          warn(...args: any[]) {
            warnings.push(args.map(item => String(item)).join(" "));
          },
        } as any,
      });
      assert.deepEqual(summary, emptyDatabaseSummary());
      assert.ok(warnings.some(item => item.includes("收集数据库摘要信息失败")));
    } finally {
      process.env.PATH = originalPath;
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});
