import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import JSZip from "jszip";
import type { DbBackupConfig } from "./backup/index.js";
import { createBackupArchive, createDatabaseDump, encryptBackupArchive, withTempDir } from "./backup/index.js";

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

async function withEnv(overrides: Record<string, string>, callback: () => Promise<void>) {
  const oldValues: Record<string, string | undefined> = {};
  for (const key of Object.keys(overrides)) {
    oldValues[key] = process.env[key];
    process.env[key] = overrides[key];
  }
  try {
    await callback();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (oldValues[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = oldValues[key];
      }
    }
  }
}

function sha256(buffer: Buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function readAndVerifyZip(zipPath: string, dumpFilename: string, dbType: DbBackupConfig["type"]) {
  const zip = await JSZip.loadAsync(await fs.promises.readFile(zipPath), { checkCRC32: true });
  const manifest = JSON.parse(await zip.files["manifest.json"].async("string"));
  assert.equal(manifest.format_version, 1);
  assert.equal(manifest.database_type, dbType);
  const dumpManifest = manifest.files.find((file: any) => file.name === dumpFilename);
  assert.ok(dumpManifest);
  const dumpBuffer = await zip.files[dumpFilename].async("nodebuffer");
  assert.equal(dumpBuffer.length, dumpManifest.size);
  assert.equal(sha256(dumpBuffer), dumpManifest.sha256);
  return { manifest, dumpBuffer };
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
  const { manifest, dumpBuffer } = await readAndVerifyZip(opts.zipPath, opts.dumpFilename, opts.dbType);
  assert.deepEqual(manifest, archive.manifest);
  return { manifest, dumpBuffer };
}

async function verifyZipPasswordArchive(opts: {
  dumpPath: string;
  dumpFilename: string;
  dbType: DbBackupConfig["type"];
  zipPath: string;
  password: string;
}) {
  const archive = await createBackupArchive({
    dumpPath: opts.dumpPath,
    dumpFilename: opts.dumpFilename,
    dbType: opts.dbType,
    outputZipPath: opts.zipPath,
    withUpload: false,
    zipPassword: opts.password,
    logger,
  });
  const list = execFileSync("unzip", ["-P", opts.password, "-t", opts.zipPath]).toString();
  assert.match(list, /No errors detected/);
  const manifest = JSON.parse(execFileSync("unzip", ["-P", opts.password, "-p", opts.zipPath, "manifest.json"]).toString("utf8"));
  assert.deepEqual(manifest, archive.manifest);
  const dumpManifest = manifest.files.find((file: any) => file.name === opts.dumpFilename);
  assert.ok(dumpManifest);
  const dumpBuffer = execFileSync("unzip", ["-P", opts.password, "-p", opts.zipPath, opts.dumpFilename]);
  assert.equal(dumpBuffer.length, dumpManifest.size);
  assert.equal(sha256(dumpBuffer), dumpManifest.sha256);
  assert.throws(() => execFileSync("unzip", ["-P", "definitely-wrong-zip-password", "-t", opts.zipPath], { stdio: "ignore" }));
  return dumpBuffer;
}

async function verifyOpenSslKeyArchive(opts: {
  tempDir: string;
  dumpPath: string;
  dumpFilename: string;
  dbType: DbBackupConfig["type"];
  key: string;
}) {
  const plainZipPath = path.join(opts.tempDir, "plain.zip");
  const encryptedPath = path.join(opts.tempDir, "backup.zip.enc");
  const decryptedZipPath = path.join(opts.tempDir, "decrypted.zip");
  await createBackupArchive({
    dumpPath: opts.dumpPath,
    dumpFilename: opts.dumpFilename,
    dbType: opts.dbType,
    outputZipPath: plainZipPath,
    withUpload: false,
    logger,
  });
  const encrypted = await encryptBackupArchive({
    inputPath: plainZipPath,
    outputPath: encryptedPath,
    password: opts.key,
    logger,
  });
  assert.ok(encrypted.size > 0);
  assert.equal((await fs.promises.readFile(encryptedPath)).subarray(0, 8).toString(), "Salted__");
  const keyFile = path.join(opts.tempDir, "openssl-key.txt");
  await fs.promises.writeFile(keyFile, opts.key, { mode: 0o600 });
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
    encryptedPath,
    "-out",
    decryptedZipPath,
    "-pass",
    `file:${keyFile}`,
  ]);
  const { dumpBuffer } = await readAndVerifyZip(decryptedZipPath, opts.dumpFilename, opts.dbType);
  return dumpBuffer;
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
  describeMysql("MySQL 真实导出、加密、校验和恢复", () => {
    it("导出后可校验 manifest，支持ZIP密码和OpenSSL密钥加密并恢复数据", async () => {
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
        const setupSql =
          `${cleanupSql} CREATE TABLE \`${table}\` (id INT PRIMARY KEY, val VARCHAR(200) CHARACTER SET utf8mb4) CHARACTER SET utf8mb4; ` +
          `INSERT INTO \`${table}\` VALUES (1, '证书备份测试'), (2, '特殊字符 #:&空格');`;
        const restoreAndVerify = async (dumpBuffer: Buffer) => {
          await runCommand("mysql", [...mysqlArgs, "-e", cleanupSql], { env: mysqlEnv });
          await runCommand("mysql", mysqlArgs, { env: mysqlEnv, input: dumpBuffer });
          const count = await runCommand("mysql", [...mysqlArgs, "-N", "-B", "-e", `SELECT COUNT(*) FROM \`${table}\``], { env: mysqlEnv });
          assert.equal(count.stdout.trim(), "2");
          const query = await runCommand("mysql", [...mysqlArgs, "-N", "-B", "-e", `SELECT val FROM \`${table}\` WHERE id=1`], { env: mysqlEnv });
          assert.equal(query.stdout.trim(), "证书备份测试");
        };
        try {
          await runCommand("mysql", [...mysqlArgs, "-e", setupSql], { env: mysqlEnv });
          const dumpPath = path.join(tempDir, "mysql_dump.sql");
          const dumpFilename = "db_backup_mysql_it.sql";
          const finalDumpPath = path.join(tempDir, dumpFilename);
          await withEnv(
            {
              MYSQL_PWD: "polluted-password",
              MYSQL_HOST: "invalid.invalid",
              MYSQL_TCP_PORT: "1",
              MYSQL_UNIX_PORT: "/nonexistent/mysql.sock",
            },
            async () => {
              await createDatabaseDump({ config, outputPath: dumpPath, tempDir, logger });
            }
          );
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
          assert.match(sqlText, /特殊字符/);
          await restoreAndVerify(dumpBuffer);

          if (hasCommand("unzip", ["-v"])) {
            const zipPasswordDump = await verifyZipPasswordArchive({
              dumpPath: finalDumpPath,
              dumpFilename,
              dbType: "mysql",
              zipPath: path.join(tempDir, "backup-zip-password.zip"),
              password: "zip-pass:中文!",
            });
            assert.deepEqual(zipPasswordDump, dumpBuffer);
            await restoreAndVerify(zipPasswordDump);
          }

          if (hasCommand("openssl", ["version"])) {
            const opensslDump = await verifyOpenSslKeyArchive({
              tempDir,
              dumpPath: finalDumpPath,
              dumpFilename,
              dbType: "mysql",
              key: "openssl-key:中文!",
            });
            assert.deepEqual(opensslDump, dumpBuffer);
            await restoreAndVerify(opensslDump);
          }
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

    it("检测到MyISAM等非InnoDB表时给出明确警告", async () => {
      const config = mysqlConfig as DbBackupConfig;
      const table = `certd_backup_myisam_it_${process.pid}`;
      const mysqlArgs = [
        "--protocol=TCP",
        `--host=${config.host}`,
        `--port=${config.port}`,
        `--user=${config.username}`,
        `--password=${config.password || ""}`,
        config.database,
      ];
      await withTempDir("db-backup-mysql-myisam-it-", async tempDir => {
        try {
          await runCommand("mysql", [...mysqlArgs, "-e", `DROP TABLE IF EXISTS \`${table}\`; CREATE TABLE \`${table}\` (id INT PRIMARY KEY) ENGINE=MyISAM;`]);
          const warnings: string[] = [];
          const captureLogger = {
            info() {},
            error() {},
            warn(...args: any[]) {
              warnings.push(args.map(item => String(item)).join(" "));
            },
          } as any;
          await createDatabaseDump({
            config,
            outputPath: path.join(tempDir, "mysql.sql"),
            tempDir,
            logger: captureLogger,
          });
          assert.ok(warnings.some(message => message.includes("非InnoDB表") && message.includes(table)));
        } finally {
          await runCommand("mysql", [...mysqlArgs, "-e", `DROP TABLE IF EXISTS \`${table}\``]).catch(() => undefined);
        }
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
  describePg("PostgreSQL 真实导出、加密、校验和恢复", () => {
    it("导出后可校验 manifest，支持ZIP密码和OpenSSL密钥加密并恢复数据", async () => {
      await withTempDir("db-backup-pg-it-", async tempDir => {
        const config = pgConfig as DbBackupConfig;
        const table = `certd_backup_it_${process.pid}`;
        const psqlArgs = [`--host=${config.host}`, `--port=${config.port}`, `--username=${config.username}`, `--dbname=${config.database}`, "-v", "ON_ERROR_STOP=1"];
        const psqlEnv = { PGPASSWORD: config.password || "", PGSSLMODE: "disable" };
        const cleanupSql = `DROP TABLE IF EXISTS public.${table};`;
        const setupSql =
          `${cleanupSql} CREATE TABLE public.${table} (id INT PRIMARY KEY, val VARCHAR(200)); ` +
          `INSERT INTO public.${table} VALUES (1, '证书备份测试'), (2, '特殊字符 #:&空格');`;
        const restoreAndVerify = async (dumpBuffer: Buffer, index: number) => {
          const dumpFile = path.join(tempDir, `restore_${index}.sql`);
          await fs.promises.writeFile(dumpFile, dumpBuffer);
          await runCommand("psql", [...psqlArgs, "-c", cleanupSql], { env: psqlEnv });
          await runCommand("psql", [...psqlArgs, "-f", dumpFile], { env: psqlEnv });
          const count = await runCommand("psql", [...psqlArgs, "-At", "-c", `SELECT COUNT(*) FROM public.${table}`], { env: psqlEnv });
          assert.equal(count.stdout.trim(), "2");
          const query = await runCommand("psql", [...psqlArgs, "-At", "-c", `SELECT val FROM public.${table} WHERE id=1`], { env: psqlEnv });
          assert.equal(query.stdout.trim(), "证书备份测试");
        };
        try {
          await runCommand("psql", [...psqlArgs, "-c", setupSql], { env: psqlEnv });
          const dumpPath = path.join(tempDir, "pg_dump.sql");
          const dumpFilename = "db_backup_pg_it.sql";
          const finalDumpPath = path.join(tempDir, dumpFilename);
          await withEnv(
            {
              PGPASSWORD: "polluted-password",
              PGSSLMODE: "require",
              PGSSLROOTCERT: "/nonexistent/ca.pem",
              PGSSLCERT: "/nonexistent/cert.pem",
              PGSSLKEY: "/nonexistent/key.pem",
              PGPASSFILE: "/nonexistent/.pgpass",
              PGOPTIONS: "-c statement_timeout=1",
            },
            async () => {
              await createDatabaseDump({ config, outputPath: dumpPath, tempDir, logger });
            }
          );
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
          assert.match(sqlText, /特殊字符/);
          await restoreAndVerify(dumpBuffer, 1);

          if (hasCommand("unzip", ["-v"])) {
            const zipPasswordDump = await verifyZipPasswordArchive({
              dumpPath: finalDumpPath,
              dumpFilename,
              dbType: "postgres",
              zipPath: path.join(tempDir, "backup-zip-password.zip"),
              password: "zip-pass:中文!",
            });
            assert.deepEqual(zipPasswordDump, dumpBuffer);
            await restoreAndVerify(zipPasswordDump, 2);
          }

          if (hasCommand("openssl", ["version"])) {
            const opensslDump = await verifyOpenSslKeyArchive({
              tempDir,
              dumpPath: finalDumpPath,
              dumpFilename,
              dbType: "postgres",
              key: "openssl-key:中文!",
            });
            assert.deepEqual(opensslDump, dumpBuffer);
            await restoreAndVerify(opensslDump, 3);
          }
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
