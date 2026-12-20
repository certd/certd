import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import JSZip from "jszip";
import type { DbBackupConfig } from "./backup/index.js";
import {
  createBackupArchive,
  createBackupSigningKey,
  createDatabaseDump,
  decryptBackupArchive,
  encryptBackupArchive,
  extractBackupZipEntry,
  generateBackupRsaKeyPair,
  verifyBackupRsaKeyPair,
  verifyBackupZip,
  withTempDir,
} from "./backup/index.js";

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
    signingKey: createBackupSigningKey(),
    logger,
  });
  const { manifest, dumpBuffer } = await readAndVerifyZip(opts.zipPath, opts.dumpFilename, opts.dbType);
  assert.deepEqual(manifest, archive.manifest);
  return { manifest, dumpBuffer };
}

async function verifyZipPasswordArchive(opts: {
  tempDir: string;
  dumpPath: string;
  dumpFilename: string;
  dbType: DbBackupConfig["type"];
  password: string;
}) {
  const zipPath = path.join(opts.tempDir, `zip-password-${crypto.randomBytes(4).toString("hex")}.zip`);
  await createBackupArchive({
    dumpPath: opts.dumpPath,
    dumpFilename: opts.dumpFilename,
    dbType: opts.dbType,
    outputZipPath: zipPath,
    withUpload: false,
    zipPassword: opts.password,
    signingKey: createBackupSigningKey(),
    logger,
  });
  const manifest = await verifyBackupZip(zipPath, { password: opts.password });
  assert.equal(manifest.database_type, opts.dbType);
  const extracted = await extractBackupZipEntry(zipPath, opts.dumpFilename, { password: opts.password });
  return extracted.data;
}

async function verifyRsaPublicKeyArchive(opts: {
  tempDir: string;
  dumpPath: string;
  dumpFilename: string;
  dbType: DbBackupConfig["type"];
  publicKey: string;
  privateKey: string;
  privateKeyPassphrase?: string;
}) {
  const plainZipPath = path.join(opts.tempDir, `plain-${crypto.randomBytes(4).toString("hex")}.zip`);
  const encryptedPath = path.join(opts.tempDir, `backup-${crypto.randomBytes(4).toString("hex")}.zip.enc`);
  const decryptedZipPath = path.join(opts.tempDir, `decrypted-${crypto.randomBytes(4).toString("hex")}.zip`);
  await createBackupArchive({
    dumpPath: opts.dumpPath,
    dumpFilename: opts.dumpFilename,
    dbType: opts.dbType,
    outputZipPath: plainZipPath,
    withUpload: false,
    signingKey: createBackupSigningKey(),
    logger,
  });
  const encrypted = await encryptBackupArchive({
    inputPath: plainZipPath,
    outputPath: encryptedPath,
    publicKey: opts.publicKey,
    logger,
  });
  assert.equal(encrypted.algorithm, "rsa-oaep-sha256+aes-256-gcm");
  assert.equal((await fs.promises.readFile(encryptedPath)).subarray(0, 8).toString(), "CDBKKEY1");
  await decryptBackupArchive({
    inputPath: encryptedPath,
    outputPath: decryptedZipPath,
    privateKey: opts.privateKey,
    privateKeyPassphrase: opts.privateKeyPassphrase,
  });
  const { dumpBuffer } = await readAndVerifyZip(decryptedZipPath, opts.dumpFilename, opts.dbType);
  return dumpBuffer;
}

describe("database backup real database integration", () => {
  const sqliteIt = hasCommand("sqlite3", ["-version"]) ? it : it.skip;
  sqliteIt("SQLite WAL 并发持续写入期间生成一致性备份并可完整恢复", async () => {
    await withTempDir("db-backup-wal-it-", async tempDir => {
      const dbPath = path.join(tempDir, "db.sqlite");
      const sqliteProcess = spawn("sqlite3", [dbPath], { stdio: ["pipe", "pipe", "pipe"], shell: false });
      let sqliteStderr = "";
      sqliteProcess.stderr.on("data", chunk => {
        sqliteStderr += chunk.toString();
      });
      let writing = false;
      let writerPromise: Promise<void> = Promise.resolve();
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
            "PRAGMA journal_mode=WAL;\n" +
              "PRAGMA wal_autocheckpoint=0;\n" +
              "CREATE TABLE wal_sample(id INTEGER PRIMARY KEY AUTOINCREMENT, txn INTEGER, side INTEGER, val TEXT);\n" +
              "CREATE INDEX idx_wal_txn ON wal_sample(txn);\n" +
              "CREATE TABLE wal_plain(id INTEGER PRIMARY KEY, v TEXT);\n" +
              "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x<3000) INSERT INTO wal_plain(id,v) SELECT x,'data-'||x FROM cnt;\n" +
              "INSERT INTO wal_sample(txn,side,val) VALUES (0,1,'wal-data'),(0,2,'wal-data');\n" +
              "SELECT 'WAL_READY';\n"
          );
        });
        const walPath = `${dbPath}-wal`;
        assert.equal(fs.existsSync(walPath), true);
        assert.ok((await fs.promises.stat(walPath)).size > 0);

        const writerState = { committed: 0 };
        writing = true;
        writerPromise = (async () => {
          let txn = 1;
          while (writing) {
            const sql =
              "PRAGMA busy_timeout=5000; BEGIN IMMEDIATE; " +
              `INSERT INTO wal_sample(txn,side,val) VALUES (${txn},1,'concurrent'); ` +
              `INSERT INTO wal_sample(txn,side,val) VALUES (${txn},2,'concurrent'); COMMIT;`;
            try {
              await runCommand("sqlite3", [dbPath, sql]);
              writerState.committed++;
            } catch (e) {
              // 备份期间偶发锁等待失败可以忽略，并发写入会持续尝试
            }
            txn++;
          }
        })();
        for (let i = 0; i < 50 && writerState.committed < 1; i++) {
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.ok(writerState.committed >= 1);

        const dumpPath = path.join(tempDir, "backup.sqlite");
        await createDatabaseDump({
          config: { type: "sqlite", database: dbPath },
          outputPath: dumpPath,
          tempDir,
          logger,
        });
        assert.ok(writerState.committed >= 1);
        writing = false;
        await writerPromise;

        const dumpFilename = "Certd_db_backup_20261219_v1.48.0_SQLite.sqlite";
        const verifyRestoredSqlite = async (filePath: string) => {
          const integrity = await runCommand("sqlite3", [filePath, "PRAGMA integrity_check"]);
          assert.equal(integrity.stdout.trim(), "ok");
          const index = await runCommand("sqlite3", [filePath, "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_wal_txn'"]);
          assert.equal(index.stdout.trim(), "idx_wal_txn");
          const brokenTransactions = await runCommand(
            "sqlite3",
            [filePath, "SELECT COUNT(*) FROM (SELECT txn FROM wal_sample GROUP BY txn HAVING COUNT(*) != 2)"]
          );
          assert.equal(brokenTransactions.stdout.trim(), "0");
          const initialValue = await runCommand("sqlite3", [filePath, "SELECT val FROM wal_sample WHERE txn=0 AND side=1"]);
          assert.equal(initialValue.stdout.trim(), "wal-data");
          const plainCount = await runCommand("sqlite3", [filePath, "SELECT COUNT(*) FROM wal_plain"]);
          assert.equal(plainCount.stdout.trim(), "3000");
        };
        const verifyAndRestore = async (label: string, dumpBuffer: Buffer) => {
          const restoredPath = path.join(tempDir, `restored-${label}.sqlite`);
          await fs.promises.writeFile(restoredPath, dumpBuffer);
          await verifyRestoredSqlite(restoredPath);
        };

        const plain = await verifyArchiveAndExtract({
          dumpPath,
          dumpFilename,
          dbType: "sqlite",
          zipPath: path.join(tempDir, "backup.zip"),
        });
        await verifyAndRestore("plain", plain.dumpBuffer);

        const zipPasswordDump = await verifyZipPasswordArchive({
          tempDir,
          dumpPath,
          dumpFilename,
          dbType: "sqlite",
          password: "sqlite-zip-pass:中文!",
        });
        await verifyAndRestore("zip-password", zipPasswordDump);

        const keyPair = await generateBackupRsaKeyPair(2048, "sqlite-key-pass-123");
        assert.equal(
          verifyBackupRsaKeyPair(keyPair.publicKey, keyPair.privateKey, "sqlite-key-pass-123"),
          true
        );
        const rsaDump = await verifyRsaPublicKeyArchive({
          tempDir,
          dumpPath,
          dumpFilename,
          dbType: "sqlite",
          publicKey: keyPair.publicKey,
          privateKey: keyPair.privateKey,
          privateKeyPassphrase: "sqlite-key-pass-123",
        });
        await verifyAndRestore("rsa", rsaDump);
      } finally {
        writing = false;
        await writerPromise.catch(() => undefined);
        sqliteProcess.kill();
      }
    });
  });

  const mysqlDbType: DbBackupConfig["type"] = process.env.CERTD_BACKUP_TEST_MYSQL_TYPE === "mariadb" ? "mariadb" : "mysql";
  const mysqlConfig: DbBackupConfig | null = process.env.CERTD_BACKUP_TEST_MYSQL_HOST
    ? {
        type: mysqlDbType,
        host: process.env.CERTD_BACKUP_TEST_MYSQL_HOST,
        port: Number(process.env.CERTD_BACKUP_TEST_MYSQL_PORT || 3306),
        username: process.env.CERTD_BACKUP_TEST_MYSQL_USER,
        password: process.env.CERTD_BACKUP_TEST_MYSQL_PASSWORD,
        database: process.env.CERTD_BACKUP_TEST_MYSQL_DATABASE as string,
      }
    : null;
  const describeMysql = mysqlConfig ? describe : describe.skip;
  describeMysql("MySQL 真实导出、加密、校验和恢复", () => {
    it("导出后可校验 manifest，支持ZIP AES-256密码和RSA公钥加密并恢复数据", async () => {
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
            dbType: mysqlDbType,
            zipPath: path.join(tempDir, "backup.zip"),
          });
          const sqlText = dumpBuffer.toString("utf8");
          assert.match(sqlText, new RegExp(`CREATE TABLE \`${table}\``));
          assert.match(sqlText, /证书备份测试/);
          assert.match(sqlText, /特殊字符/);
          await restoreAndVerify(dumpBuffer);

          const passwordDump = await verifyZipPasswordArchive({
            tempDir,
            dumpPath: finalDumpPath,
            dumpFilename,
            dbType: mysqlDbType,
            password: "p@ss word:中文!",
          });
          assert.deepEqual(passwordDump, dumpBuffer);
          await restoreAndVerify(passwordDump);

          const keyPair = await generateBackupRsaKeyPair(2048);
          assert.equal(verifyBackupRsaKeyPair(keyPair.publicKey, keyPair.privateKey), true);
          const keyDump = await verifyRsaPublicKeyArchive({
            tempDir,
            dumpPath: finalDumpPath,
            dumpFilename,
            dbType: mysqlDbType,
            publicKey: keyPair.publicKey,
            privateKey: keyPair.privateKey,
          });
          assert.deepEqual(keyDump, dumpBuffer);
          await restoreAndVerify(keyDump);
        } finally {
          await runCommand("mysql", [...mysqlArgs, "-e", cleanupSql], { env: mysqlEnv }).catch(() => undefined);
        }
      });
    });

    it("MySQL 密码错误时备份失败且不残留部分SQL文件", async () => {
      const config = { ...(mysqlConfig as DbBackupConfig), password: "definitely-wrong-password" };
      await withTempDir("db-backup-mysql-fail-it-", async tempDir => {
        const outputPath = path.join(tempDir, "mysql.sql");
        await assert.rejects(
          () =>
            createDatabaseDump({
              config,
              outputPath,
              tempDir,
              logger,
            }),
          /执行失败/
        );
        assert.equal(fs.existsSync(outputPath), false);
      });
    });

    it("检测到MyISAM等非InnoDB表时默认拒绝，显式允许后才继续", async () => {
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
          const outputPath = path.join(tempDir, "mysql.sql");
          await assert.rejects(
            () =>
              createDatabaseDump({
                config: { ...config, ssl: { rejectUnauthorized: false } },
                outputPath,
                tempDir,
                logger: captureLogger,
              }),
            /非InnoDB表/
          );
          assert.equal(fs.existsSync(outputPath), false);
          await createDatabaseDump({
            config: { ...config, ssl: { rejectUnauthorized: false } },
            outputPath,
            tempDir,
            logger: captureLogger,
            allowMysqlEngineCheckFailure: true,
          });
          assert.ok(warnings.some(message => message.includes("非InnoDB表") && message.includes(table)));
          assert.ok((await fs.promises.stat(outputPath)).size > 0);
        } finally {
          await runCommand("mysql", [...mysqlArgs, "-e", `DROP TABLE IF EXISTS \`${table}\``]).catch(() => undefined);
        }
      });
    });
    it("MySQL TLS CA校验失败时终止备份并清理部分文件", async () => {
      const config = mysqlConfig as DbBackupConfig;
      await withTempDir("db-backup-mysql-tls-fail-it-", async tempDir => {
        const invalidCa = path.join(tempDir, "invalid-ca.pem");
        await fs.promises.writeFile(invalidCa, "-----BEGIN CERTIFICATE-----\nINVALID\n-----END CERTIFICATE-----\n", { mode: 0o644 });
        const outputPath = path.join(tempDir, "mysql.sql");
        await assert.rejects(
          () =>
            createDatabaseDump({
              config: { ...config, ssl: { ca: invalidCa, rejectUnauthorized: true } },
              outputPath,
              tempDir,
              logger,
            }),
          /TLS\/SSL连接失败/
        );
        assert.equal(fs.existsSync(outputPath), false);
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
    it("导出后可校验 manifest，支持ZIP AES-256密码和RSA公钥加密并恢复数据", async () => {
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

          const passwordDump = await verifyZipPasswordArchive({
            tempDir,
            dumpPath: finalDumpPath,
            dumpFilename,
            dbType: "postgres",
            password: "p@ss word:中文!",
          });
          assert.deepEqual(passwordDump, dumpBuffer);
          await restoreAndVerify(passwordDump, 2);

          const otherKeyPair = await generateBackupRsaKeyPair(2048);
          const keyPair = await generateBackupRsaKeyPair(2048, "pg-key-pass-123");
          assert.equal(verifyBackupRsaKeyPair(keyPair.publicKey, keyPair.privateKey, "pg-key-pass-123"), true);
          assert.equal(verifyBackupRsaKeyPair(keyPair.publicKey, otherKeyPair.privateKey), false);
          const keyDump = await verifyRsaPublicKeyArchive({
            tempDir,
            dumpPath: finalDumpPath,
            dumpFilename,
            dbType: "postgres",
            publicKey: keyPair.publicKey,
            privateKey: keyPair.privateKey,
            privateKeyPassphrase: "pg-key-pass-123",
          });
          assert.deepEqual(keyDump, dumpBuffer);
          await restoreAndVerify(keyDump, 3);
        } finally {
          await runCommand("psql", [...psqlArgs, "-c", cleanupSql], { env: psqlEnv }).catch(() => undefined);
        }
      });
    });

    it("PostgreSQL 密码错误时备份失败且不残留部分SQL文件", async () => {
      const config = { ...(pgConfig as DbBackupConfig), password: "definitely-wrong-password" };
      await withTempDir("db-backup-pg-fail-it-", async tempDir => {
        const outputPath = path.join(tempDir, "pg.sql");
        await assert.rejects(
          () =>
            createDatabaseDump({
              config,
              outputPath,
              tempDir,
              logger,
            }),
          /执行失败/
        );
        assert.equal(fs.existsSync(outputPath), false);
      });
    });

    it("PostgreSQL TLS加密连接可备份，错误CA时失败且不残留文件", async () => {
      const config = pgConfig as DbBackupConfig;
      await withTempDir("db-backup-pg-tls-it-", async tempDir => {
        const okOutput = path.join(tempDir, "pg-tls-ok.sql");
        await createDatabaseDump({
          config: { ...config, ssl: { rejectUnauthorized: false } },
          outputPath: okOutput,
          tempDir,
          logger,
        });
        assert.ok((await fs.promises.stat(okOutput)).size > 0);

        const invalidCa = path.join(tempDir, "invalid-ca.pem");
        await fs.promises.writeFile(invalidCa, "-----BEGIN CERTIFICATE-----\nINVALID\n-----END CERTIFICATE-----\n", { mode: 0o644 });
        const badOutput = path.join(tempDir, "pg-tls-bad.sql");
        await assert.rejects(
          () =>
            createDatabaseDump({
              config: { ...config, ssl: { ca: invalidCa, rejectUnauthorized: true } },
              outputPath: badOutput,
              tempDir,
              logger,
            }),
          /执行失败/
        );
        assert.equal(fs.existsSync(badOutput), false);
      });
    });
  });
});
