import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import JSZip from "jszip";
import type { DbBackupConfig } from "./backup/index.js";
import { createBackupArchive, createDatabaseDump, withTempDir } from "./backup/index.js";

const logger = { info() {}, warn() {}, error() {} } as any;

function hasCommand(cmd: string, args: string[] = ["--version"]) {
  try {
    execFileSync(cmd, args, { stdio: "ignore" });
    return true;
  } catch (e) {
    return false;
  }
}

async function runCommand(
  cmd: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; input?: string | Buffer } = {}
): Promise<{ stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: { ...process.env, ...(opts.env || {}) },
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", chunk => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      reject(new Error(`${cmd} 执行失败，退出码 ${code}：${stderr.trim()}`));
    });
    if (opts.input !== undefined) {
      child.stdin.end(opts.input);
    } else {
      child.stdin.end();
    }
  });
}

async function verifyArchiveAndExtract(opts: { dumpPath: string; dumpFilename: string; dbType: DbBackupConfig["type"]; zipPath: string }) {
  const archive = await createBackupArchive({
    dumpPath: opts.dumpPath,
    dumpFilename: opts.dumpFilename,
    dbType: opts.dbType,
    outputZipPath: opts.zipPath,
    withUpload: false,
    logger,
  });
  const zip = await JSZip.loadAsync(await fs.promises.readFile(opts.zipPath), { checkCRC32: true });
  const manifest = JSON.parse(await zip.files["manifest.json"].async("string"));
  assert.deepEqual(manifest, archive.manifest);
  assert.equal(manifest.format_version, 1);
  assert.equal(manifest.database_type, opts.dbType);
  const dumpManifest = manifest.files.find((file: any) => file.name === opts.dumpFilename);
  assert.ok(dumpManifest);
  const dumpBuffer = await zip.files[opts.dumpFilename].async("nodebuffer");
  assert.equal(dumpBuffer.length, dumpManifest.size);
  assert.equal(crypto.createHash("sha256").update(dumpBuffer).digest("hex"), dumpManifest.sha256);
  return { manifest, dumpBuffer };
}

describe("database backup real database integration", () => {
  const sqliteIt = hasCommand("sqlite3", ["-version"]) ? it : it.skip;
  sqliteIt("SQLite WAL 未checkpoint数据可生成一致性备份并恢复", async () => {
    await withTempDir("db-backup-wal-it-", async tempDir => {
      const dbPath = path.join(tempDir, "db.sqlite");
      const sqliteProcess = spawn("sqlite3", [dbPath], { stdio: ["pipe", "pipe", "pipe"], shell: false });
      let sqliteStderr = "";
      sqliteProcess.stderr.on("data", chunk => {
        sqliteStderr += chunk.toString();
      });
      try {
        await new Promise<void>((resolve, reject) => {
          let stdout = "";
          sqliteProcess.stdout.on("data", chunk => {
            stdout += chunk.toString();
            if (stdout.includes("WAL_READY")) {
              resolve();
            }
          });
          sqliteProcess.on("error", reject);
          sqliteProcess.on("exit", code => {
            if (code !== 0) {
              reject(new Error(`sqlite3 异常退出(${code})：${sqliteStderr}`));
            }
          });
          sqliteProcess.stdin.write(
            "PRAGMA journal_mode=WAL;\nPRAGMA wal_autocheckpoint=0;\nCREATE TABLE wal_sample(id INTEGER PRIMARY KEY, v TEXT);\nINSERT INTO wal_sample VALUES (1, 'wal-data');\nSELECT 'WAL_READY';\n"
          );
        });
        const walPath = `${dbPath}-wal`;
        assert.equal(fs.existsSync(walPath), true);
        assert.ok((await fs.promises.stat(walPath)).size > 0);

        const dumpPath = path.join(tempDir, "backup.sqlite");
        await createDatabaseDump({
          config: { type: "sqlite", database: dbPath },
          outputPath: dumpPath,
          tempDir,
          logger,
        });
        const restoredValue = await runCommand("sqlite3", [dumpPath, "SELECT v FROM wal_sample WHERE id=1"]);
        assert.equal(restoredValue.stdout.trim(), "wal-data");
      } finally {
        sqliteProcess.kill();
      }
    });
  });

  const mysqlConfig: DbBackupConfig | null = process.env.CERTD_BACKUP_TEST_MYSQL_HOST
    ? {
        type: "mysql",
        host: process.env.CERTD_BACKUP_TEST_MYSQL_HOST,
        port: Number(process.env.CERTD_BACKUP_TEST_MYSQL_PORT || 3306),
        username: process.env.CERTD_BACKUP_TEST_MYSQL_USER,
        password: process.env.CERTD_BACKUP_TEST_MYSQL_PASSWORD,
        database: process.env.CERTD_BACKUP_TEST_MYSQL_DATABASE as string,
      }
    : null;
  const describeMysql = mysqlConfig ? describe : describe.skip;
  describeMysql("MySQL 真实导出、校验和恢复", () => {
    it("导出后可校验 manifest 并恢复到数据库", async () => {
      await withTempDir("db-backup-mysql-it-", async tempDir => {
        const config = mysqlConfig as DbBackupConfig;
        const table = `certd_backup_it_${process.pid}`;
        const mysqlArgs = [
          "--protocol=TCP",
          `--host=${config.host}`,
          `--port=${config.port}`,
          `--user=${config.username}`,
          `--password=${config.password || ""}`,
          config.database,
        ];
        const mysqlEnv = {};
        const cleanupSql = `DROP TABLE IF EXISTS \`${table}\`;`;
        try {
          await runCommand(
            "mysql",
            [...mysqlArgs, "-e", `${cleanupSql} CREATE TABLE \`${table}\` (id INT PRIMARY KEY, val VARCHAR(100)); INSERT INTO \`${table}\` VALUES (1, '证书备份测试');`],
            { env: mysqlEnv }
          );
          const dumpPath = path.join(tempDir, "mysql_dump.sql");
          const dumpFilename = "db_backup_mysql_it.sql";
          const finalDumpPath = path.join(tempDir, dumpFilename);
          // createDatabaseDump 使用与正式插件相同的逻辑，仅输出路径名不同
          await createDatabaseDump({ config, outputPath: dumpPath, tempDir, logger });
          await fs.promises.rename(dumpPath, finalDumpPath);
          const { dumpBuffer } = await verifyArchiveAndExtract({
            dumpPath: finalDumpPath,
            dumpFilename,
            dbType: "mysql",
            zipPath: path.join(tempDir, "backup.zip"),
          });
          const sqlText = dumpBuffer.toString("utf8");
          assert.match(sqlText, new RegExp(`CREATE TABLE \`${table}\``));
          assert.match(sqlText, /证书备份测试/);

          await runCommand("mysql", [...mysqlArgs, "-e", cleanupSql], { env: mysqlEnv });
          await runCommand("mysql", mysqlArgs, { env: mysqlEnv, input: dumpBuffer });
          const query = await runCommand("mysql", [...mysqlArgs, "-N", "-B", "-e", `SELECT val FROM \`${table}\` WHERE id=1`], { env: mysqlEnv });
          assert.equal(query.stdout.trim(), "证书备份测试");
        } finally {
          await runCommand("mysql", [...mysqlArgs, "-e", cleanupSql], { env: mysqlEnv }).catch(() => undefined);
        }
      });
    });

    it("MySQL 密码错误时备份失败", async () => {
      const config = { ...(mysqlConfig as DbBackupConfig), password: "definitely-wrong-password" };
      await withTempDir("db-backup-mysql-fail-it-", async tempDir => {
        await assert.rejects(
          () =>
            createDatabaseDump({
              config,
              outputPath: path.join(tempDir, "mysql.sql"),
              tempDir,
              logger,
            }),
          /执行失败/
        );
      });
    });
  });

  const pgConfig: DbBackupConfig | null = process.env.CERTD_BACKUP_TEST_PG_HOST
    ? {
        type: "postgres",
        host: process.env.CERTD_BACKUP_TEST_PG_HOST,
        port: Number(process.env.CERTD_BACKUP_TEST_PG_PORT || 5432),
        username: process.env.CERTD_BACKUP_TEST_PG_USER,
        password: process.env.CERTD_BACKUP_TEST_PG_PASSWORD,
        database: process.env.CERTD_BACKUP_TEST_PG_DATABASE as string,
      }
    : null;
  const describePg = pgConfig ? describe : describe.skip;
  describePg("PostgreSQL 真实导出、校验和恢复", () => {
    it("导出后可校验 manifest 并恢复到数据库", async () => {
      await withTempDir("db-backup-pg-it-", async tempDir => {
        const config = pgConfig as DbBackupConfig;
        const table = `certd_backup_it_${process.pid}`;
        const psqlArgs = [`--host=${config.host}`, `--port=${config.port}`, `--username=${config.username}`, `--dbname=${config.database}`, "-v", "ON_ERROR_STOP=1"];
        const psqlEnv = { PGPASSWORD: config.password || "", PGSSLMODE: "disable" };
        const cleanupSql = `DROP TABLE IF EXISTS public.${table};`;
        try {
          await runCommand(
            "psql",
            [...psqlArgs, "-c", `${cleanupSql} CREATE TABLE public.${table} (id INT PRIMARY KEY, val VARCHAR(100)); INSERT INTO public.${table} VALUES (1, '证书备份测试');`],
            { env: psqlEnv }
          );
          const dumpPath = path.join(tempDir, "pg_dump.sql");
          const dumpFilename = "db_backup_pg_it.sql";
          const finalDumpPath = path.join(tempDir, dumpFilename);
          await createDatabaseDump({ config, outputPath: dumpPath, tempDir, logger });
          await fs.promises.rename(dumpPath, finalDumpPath);
          const { dumpBuffer } = await verifyArchiveAndExtract({
            dumpPath: finalDumpPath,
            dumpFilename,
            dbType: "postgres",
            zipPath: path.join(tempDir, "backup.zip"),
          });
          const sqlText = dumpBuffer.toString("utf8");
          assert.match(sqlText, new RegExp(`CREATE TABLE public\\.${table}`));
          assert.match(sqlText, /证书备份测试/);

          await runCommand("psql", [...psqlArgs, "-c", cleanupSql], { env: psqlEnv });
          await runCommand("psql", [...psqlArgs, "-f", finalDumpPath], { env: psqlEnv });
          const query = await runCommand("psql", [...psqlArgs, "-At", "-c", `SELECT val FROM public.${table} WHERE id=1`], { env: psqlEnv });
          assert.equal(query.stdout.trim(), "证书备份测试");
        } finally {
          await runCommand("psql", [...psqlArgs, "-c", cleanupSql], { env: psqlEnv }).catch(() => undefined);
        }
      });
    });

    it("PostgreSQL 密码错误时备份失败", async () => {
      const config = { ...(pgConfig as DbBackupConfig), password: "definitely-wrong-password" };
      await withTempDir("db-backup-pg-fail-it-", async tempDir => {
        await assert.rejects(
          () =>
            createDatabaseDump({
              config,
              outputPath: path.join(tempDir, "pg.sql"),
              tempDir,
              logger,
            }),
          /执行失败/
        );
      });
    });
  });
});
