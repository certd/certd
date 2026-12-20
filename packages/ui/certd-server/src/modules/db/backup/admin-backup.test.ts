import assert from "node:assert/strict";
import fs from "node:fs";
import JSZip from "jszip";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  createBackupArchive,
  generateBackupRsaKeyPair,
  createBackupSigningKey,
  listLocalBackupFiles,
  previewBackupArchive,
  resolveBackupFile,
  restoreDatabaseFromBackup,
  runLocalDatabaseBackup,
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

async function createTestSigningKey(_tempDir?: string) {
  return createBackupSigningKey();
}

function createSqliteDb(dbPath: string, value = "original") {
  execFileSync("sqlite3", [dbPath, `CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, '${value}'), (2, 'keep');`]);
}

function querySqlite(dbPath: string, sql: string) {
  return execFileSync("sqlite3", [dbPath, sql]).toString().trim();
}

describe("database backup admin runner and restore", () => {
  const sqliteIt = hasSqlite3Cli() ? it : it.skip;

  sqliteIt("本地备份、列表、预览与无加密恢复流程", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-plain-test-"));
    try {
      const dbPath = path.join(tempDir, "source.sqlite");
      const backupDir = path.join(tempDir, "backups");
      const signingKey = await createTestSigningKey(tempDir);
      createSqliteDb(dbPath);
      const result = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: dbPath },
        backupDir,
        filePrefix: "Certd_db_backup",
        withUpload: false,
        signingKey,
        logger,
      });
      assert.ok(fs.existsSync(result.path));
      assert.equal(result.encryption, "none");
      const listed = await listLocalBackupFiles({ backupDir });
      assert.equal(listed.resolvedDir, backupDir);
      const listedItem = listed.files.find(file => file.name === result.filename);
      assert.ok(listedItem);
      assert.equal(listedItem.encryption, "none");

      const preview = await previewBackupArchive({
        filePath: result.path,
        currentDbType: "sqlite",
        logger,
      } as any);
      assert.equal("needCredential" in preview && preview.needCredential, false);
      assert.equal((preview as any).encryption, "plain");
      assert.equal((preview as any).manifest.database_type, "sqlite");
      assert.equal((preview as any).manifest.backup_source, "manual");
      assert.equal((preview as any).filenameModified, false);
      assert.ok((preview as any).databaseFile.endsWith(".sqlite"));

      execFileSync("sqlite3", [dbPath, "UPDATE sample SET val='modified' WHERE id=1; INSERT INTO sample VALUES (3,'extra');"]);
      assert.equal(querySqlite(dbPath, "SELECT val FROM sample WHERE id=1"), "modified");
      await restoreDatabaseFromBackup({
          acceptInstanceMismatchRisk: true,
        filePath: result.path,
        config: { type: "sqlite", database: dbPath },
        trustedSigningPublicKeys: [signingKey.publicKeyPem],
        logger,
      });
      assert.equal(querySqlite(dbPath, "SELECT val FROM sample WHERE id=1"), "original");
      assert.equal(querySqlite(dbPath, "SELECT COUNT(*) FROM sample"), "2");
      assert.equal(querySqlite(dbPath, "PRAGMA integrity_check"), "ok");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("按文件内容识别ZIP密码加密并支持改名后预览恢复", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-password-test-"));
    try {
      const dbPath = path.join(tempDir, "source.sqlite");
      const backupDir = path.join(tempDir, "backups");
      const signingKey = await createTestSigningKey(tempDir);
      createSqliteDb(dbPath);
      const result = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: dbPath },
        backupDir,
        backupPassword: "zip-secret-pass",
        withUpload: false,
        signingKey,
        logger,
      });
      assert.equal(result.encryption, "password");
      const renamedPath = path.join(backupDir, "misleading-name.bak");
      await fs.promises.rename(result.path, renamedPath);
      const listedAfterRename = await listLocalBackupFiles({ backupDir });
      const renamedItem = listedAfterRename.files.find(file => file.name === "misleading-name.bak");
      assert.ok(renamedItem, "改名后的备份文件内容可识别，应继续展示");
      assert.equal(renamedItem.encryption, "password");
      assert.equal(renamedItem.filenameModified, true);

      const initialPreview = await previewBackupArchive({
        filePath: renamedPath,
        currentDbType: "sqlite",
        logger,
      } as any);
      assert.deepEqual(initialPreview, { needCredential: true, encryption: "password" });
      await assert.rejects(
        () =>
          previewBackupArchive({
            filePath: renamedPath,
            password: "wrong-password",
            currentDbType: "sqlite",
            logger,
          } as any),
        /密码错误|认证失败/
      );
      const preview = await previewBackupArchive({
        filePath: renamedPath,
        password: "zip-secret-pass",
        currentDbType: "sqlite",
        logger,
      } as any);
      assert.equal((preview as any).encryption, "password");
      assert.equal((preview as any).filenameModified, true);
      assert.equal((preview as any).manifest.database_type, "sqlite");

      execFileSync("sqlite3", [dbPath, "DELETE FROM sample WHERE id=2;"]);
      await restoreDatabaseFromBackup({
          acceptInstanceMismatchRisk: true,
        filePath: renamedPath,
        config: { type: "sqlite", database: dbPath },
        password: "zip-secret-pass",
        trustedSigningPublicKeys: [signingKey.publicKeyPem],
        logger,
      });
      assert.equal(querySqlite(dbPath, "SELECT COUNT(*) FROM sample"), "2");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("按文件内容识别RSA密钥加密并支持改名后预览恢复", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-key-test-"));
    try {
      const dbPath = path.join(tempDir, "source.sqlite");
      const backupDir = path.join(tempDir, "backups");
      createSqliteDb(dbPath);
      const keyPair = await generateBackupRsaKeyPair(2048, "key-pass-123");
      const otherKeyPair = await generateBackupRsaKeyPair(2048);
      const signingKey = await createTestSigningKey(tempDir);
      const result = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: dbPath },
        backupDir,
        backupKey: keyPair.publicKey,
        withUpload: false,
        signingKey,
        logger,
      });
      assert.equal(result.encryption, "key");
      const renamedPath = path.join(backupDir, "misleading-name.zip");
      await fs.promises.rename(result.path, renamedPath);
      const listedAfterRename = await listLocalBackupFiles({ backupDir });
      assert.equal(listedAfterRename.files.find(file => file.name === "misleading-name.zip")?.encryption, "key");

      const initialPreview = await previewBackupArchive({
        filePath: renamedPath,
        currentDbType: "sqlite",
        logger,
      } as any);
      assert.deepEqual(initialPreview, { needCredential: true, encryption: "key" });
      await assert.rejects(
        () =>
          previewBackupArchive({
            filePath: renamedPath,
            privateKey: otherKeyPair.privateKey,
            currentDbType: "sqlite",
            logger,
          } as any),
        /解密失败|私钥不匹配/
      );
      const preview = await previewBackupArchive({
        filePath: renamedPath,
        privateKey: keyPair.privateKey,
        privateKeyPassphrase: "key-pass-123",
        currentDbType: "sqlite",
        logger,
      } as any);
      assert.equal((preview as any).encryption, "key");
      assert.equal((preview as any).manifest.database_type, "sqlite");

      execFileSync("sqlite3", [dbPath, "UPDATE sample SET val='changed';"]);
      await restoreDatabaseFromBackup({
          acceptInstanceMismatchRisk: true,
        filePath: renamedPath,
        config: { type: "sqlite", database: dbPath },
        privateKey: keyPair.privateKey,
        privateKeyPassphrase: "key-pass-123",
        trustedSigningPublicKeys: [signingKey.publicKeyPem],
        logger,
      });
      assert.equal(querySqlite(dbPath, "SELECT val FROM sample WHERE id=1"), "original");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("备份文件名拒绝路径穿越且列表仅返回普通备份文件", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-path-test-"));
    try {
      await assert.rejects(() => resolveBackupFile(tempDir, "../secret.zip"), /文件名不合法/);
      await assert.rejects(() => resolveBackupFile(tempDir, "sub/secret.zip"), /文件名不合法/);
      await fs.promises.writeFile(path.join(tempDir, "readme.txt"), "x");
      await fs.promises.writeFile(path.join(tempDir, "valid.zip"), "zip");
      const target = path.join(tempDir, "real.zip");
      await fs.promises.writeFile(target, "real");
      await fs.promises.symlink(target, path.join(tempDir, "link.zip"));
      const listed = await listLocalBackupFiles({ backupDir: tempDir });
      assert.deepEqual(
        listed.files.map(file => file.name).sort(),
        ["real.zip", "valid.zip"]
      );
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("MySQL恢复命令使用默认配置文件与标准输入且不暴露密码", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-mysql-restore-test-"));
    const originalPath = process.env.PATH;
    try {
      const binDir = path.join(tempDir, "bin");
      await fs.promises.mkdir(binDir);
      const argsLog = path.join(tempDir, "mysql-args.log");
      const stdinLog = path.join(tempDir, "mysql-stdin.sql");
      const script = `#!/bin/sh
case " $* " in
  *" --version "*) echo "mysql  Ver 8.4.13 for Linux on x86_64"; exit 0 ;;
esac
printf '%s\\n' "$@" > "${argsLog}"
cat > "${stdinLog}"
`;
      await fs.promises.writeFile(path.join(binDir, "mysql"), script, { mode: 0o755 });
      process.env.PATH = `${binDir}:${originalPath}`;
      const dumpPath = path.join(tempDir, "source.sql");
      const dumpContent = "CREATE TABLE sample(id INT PRIMARY KEY); INSERT INTO sample VALUES (1);\n";
      await fs.promises.writeFile(dumpPath, dumpContent);
      const zipPath = path.join(tempDir, "backup.zip");
      const signingKey = await createTestSigningKey(tempDir);
      await createBackupArchive({
        dumpPath,
        dumpFilename: "Certd_db_backup_MySQL.sql",
        dbType: "mysql",
        outputZipPath: zipPath,
        withUpload: false,
        signingKey,
        logger,
      });
      await restoreDatabaseFromBackup({
          acceptInstanceMismatchRisk: true,
        filePath: zipPath,
        config: { type: "mysql", host: "db.local", port: 3306, username: "backup", password: "mysql-secret-pass", database: "certd" },
        trustedSigningPublicKeys: [signingKey.publicKeyPem],
        logger,
      });
      const argsText = await fs.promises.readFile(argsLog, "utf8");
      assert.ok(argsText.includes("--defaults-file="));
      assert.ok(argsText.includes("--database") || argsText.includes("certd"));
      assert.ok(argsText.includes("--ssl-mode=DISABLED"));
      assert.equal(argsText.includes("mysql-secret-pass"), false);
      assert.equal(await fs.promises.readFile(stdinLog, "utf8"), dumpContent);
    } finally {
      process.env.PATH = originalPath;
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("PostgreSQL恢复命令使用psql隔离环境且不暴露密码", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-pg-restore-test-"));
    try {
      const binDir = path.join(tempDir, "bin");
      await fs.promises.mkdir(binDir);
      const argsLog = path.join(tempDir, "psql-args.log");
      const copiedDump = path.join(tempDir, "psql-input.sql");
      const pgDumpPath = path.join(binDir, "pg_dump");
      await fs.promises.writeFile(pgDumpPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const psqlScript = `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "psql (PostgreSQL) 18.7)"
  exit 0
fi
printf '%s\\n' "$@" > "${argsLog}"
for arg in "$@"; do
  case "$arg" in
    --file=*) cp "\${arg#--file=}" "${copiedDump}" ;;
  esac
done
`;
      await fs.promises.writeFile(path.join(binDir, "psql"), psqlScript, { mode: 0o755 });
      const dumpPath = path.join(tempDir, "source.sql");
      const dumpContent = "SET statement_timeout = 0;\nCREATE TABLE sample(id INT PRIMARY KEY);\n";
      await fs.promises.writeFile(dumpPath, dumpContent);
      const zipPath = path.join(tempDir, "backup.zip");
      const signingKey = await createTestSigningKey(tempDir);
      await createBackupArchive({
        dumpPath,
        dumpFilename: "Certd_db_backup_PostgreSQL.sql",
        dbType: "postgres",
        outputZipPath: zipPath,
        withUpload: false,
        signingKey,
        logger,
      });
      await restoreDatabaseFromBackup({
          acceptInstanceMismatchRisk: true,
        filePath: zipPath,
        config: { type: "postgres", host: "pg.local", port: 5432, username: "backup", password: "pg-secret-pass", database: "certd" },
        pgDumpPath,
        trustedSigningPublicKeys: [signingKey.publicKeyPem],
        logger,
      });
      const argsText = await fs.promises.readFile(argsLog, "utf8");
      assert.ok(argsText.includes("--no-password"));
      assert.ok(argsText.includes("ON_ERROR_STOP=1"));
      assert.ok(argsText.includes("--single-transaction"));
      assert.ok(argsText.includes("--host=pg.local"));
      assert.ok(argsText.includes("--dbname=certd"));
      assert.equal(argsText.includes("pg-secret-pass"), false);
      const restoredSql = await fs.promises.readFile(copiedDump, "utf8");
      const restrictMatch = restoredSql.match(/^\\restrict ([0-9a-f]+)\n/);
      assert.ok(restrictMatch, "恢复脚本必须使用psql restrict元命令包裹");
      assert.ok(restoredSql.includes("DROP SCHEMA IF EXISTS public CASCADE;\nCREATE SCHEMA public;\n"));
      assert.ok(restoredSql.includes(dumpContent));
      assert.ok(restoredSql.endsWith(`\\unrestrict ${restrictMatch![1]}\n`));
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  async function createPostgresRestoreFixture(tempDir: string, dumpContent: string, psqlVersion = "18.7", sharedSigningKey?: any) {
    const binDir = path.join(tempDir, "bin");
    await fs.promises.mkdir(binDir, { recursive: true });
    const pgDumpPath = path.join(binDir, "pg_dump");
    await fs.promises.writeFile(pgDumpPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const restoreCalled = path.join(tempDir, "restore-called");
    const psqlScript = `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "psql (PostgreSQL) ${psqlVersion})"
  exit 0
fi
touch "${restoreCalled}"
exit 0
`;
    await fs.promises.writeFile(path.join(binDir, "psql"), psqlScript, { mode: 0o755 });
    const dumpPath = path.join(tempDir, "source.sql");
    await fs.promises.writeFile(dumpPath, dumpContent);
    const zipPath = path.join(tempDir, "backup.zip");
    const signingKey = sharedSigningKey || (await createTestSigningKey(tempDir));
    await createBackupArchive({
      dumpPath,
      dumpFilename: "Certd_db_backup_PostgreSQL.sql",
      dbType: "postgres",
      outputZipPath: zipPath,
      withUpload: false,
      signingKey,
      logger,
    });
    return { pgDumpPath, zipPath, restoreCalled, signingPublicKeyPem: signingKey.publicKeyPem };
  }

  it("PostgreSQL恢复拒绝恶意psql元命令、多行动态SQL和注释混淆，不调用psql执行", async () => {
    const keyTempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-pg-key-"));
    const sharedSigningKey = await createTestSigningKey(keyTempDir);
    try {
      for (const [label, dumpContent, expected] of [
      ["meta", "SET statement_timeout = 0;\n\\! touch /tmp/pwned\n", /不安全的psql元命令/],
      ["meta-inline", "SELECT 1; \\! touch /tmp/pwned\n", /不安全的psql元命令/],
      ["copy-program", "COPY sample FROM PROGRAM 'touch /tmp/pwned';\n", /不安全的SQL内容|不支持的COPY来源/],
      ["copy-program-comment", "COPY sample FROM /**/ PROGRAM 'touch /tmp/pwned';\n", /不安全的SQL内容/],
      ["copy-to-program", "COPY (SELECT 1) TO PROGRAM 'touch /tmp/pwned';\n", /不安全的SQL内容/],
      ["copy-file", "COPY sample FROM '/etc/passwd';\n", /不支持的COPY来源/],
      ["file-read", "SELECT pg_read_file('/etc/passwd');\n", /不安全的SQL内容/],
      ["file-read-multiline", "SELECT\n  pg_catalog.pg_read_file(\n    '/etc/passwd'\n  );\n", /不安全的SQL内容/],
      ["file-read-comment", "SELECT pg_read_file /* comment */ ('/etc/passwd');\n", /不安全的SQL内容/],
      ["create-function", "CREATE FUNCTION evil() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql;\n", /不安全的SQL内容/],
      ["create-function-comment", "CREATE/**/OR/**/REPLACE/**/FUNCTION evil() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql;\n", /不安全的SQL内容/],
      [
        "do-multiline-dynamic",
        "DO\n$$\nBEGIN\n  EXECUTE 'SELECT pg_' || 'read_file(''/etc/passwd'')';\nEND\n$$;\n",
        /DO匿名代码块/,
      ],
      [
        "do-comment",
        "DO /* nested /* comment */ still */ $$\nBEGIN\n  EXECUTE 'ALTER SYSTEM SET shared_buffers=''1GB'''; \nEND\n$$;\n",
        /DO匿名代码块/,
      ],
      [
        "do-dollar-tag",
        "DO $body$\nBEGIN\n  EXECUTE 'SELECT pg_' || 'read_file(...)'; \nEND\n$body$;\n",
        /DO匿名代码块/,
      ],
      ["alter-system", "ALTER SYSTEM SET shared_buffers = '1GB';\n", /不安全的SQL内容/],
      ["set-authorization", "SET SESSION AUTHORIZATION superuser;\n", /不安全的SQL内容/],
      ["set-role", "SET ROLE superuser;\n", /不安全的SQL内容/],
      ["create-language", "CREATE TRUSTED PROCEDURAL LANGUAGE plpgsql HANDLER foo;\n", /不安全的SQL内容/],
      ["create-extension", "CREATE EXTENSION file_fdw;\n", /不安全的SQL内容/],
      ["unicode-file-read", "SELECT U&\"pg_read\\0066ile\"('/etc/passwd');\n", /不安全的SQL内容/],
      ["unicode-uescape", "SELECT U&\"pg_read_file\" UESCAPE '!';\n", /不安全的SQL内容/],
      ["file-read-no-parens", "SELECT pg_read_file;\n", /不安全的SQL内容/],
      ["create-operator", "CREATE OPERATOR === (LEFTARG = int, RIGHTARG = int, PROCEDURE = evil);\n", /不安全的SQL内容/],
      ["create-aggregate", "CREATE AGGREGATE evil(int) (SFUNC = int4pl, STYPE = int);\n", /不安全的SQL内容/],
      ["create-cast", "CREATE CAST (int AS text) WITH FUNCTION evil(int);\n", /不安全的SQL内容/],
      ["commit", "COMMIT;\n", /不安全的SQL内容/],
      ["rollback", "ROLLBACK;\n", /不安全的SQL内容/],
      ["begin", "BEGIN;\n", /不安全的SQL内容/],
      ["standard-strings-off", "SET standard_conforming_strings = off;\n", /不安全的SQL内容/],
      ["standard-strings-session-off", "set session standard_conforming_strings to off;\n", /不安全的SQL内容/],
      ["standard-strings-quoted-off", "SET standard_conforming_strings = 'off';\n", /不安全的SQL内容/],
      ["standard-strings-comment-off", "SET /*c*/ SESSION standard_conforming_strings = off;\n", /不安全的SQL内容/],
      [
        "standard-strings-off-backslash-combination",
        "SET standard_conforming_strings = off;\nSELECT 'a\\'; COPY sample FROM PROGRAM 'id'; --';\n",
        /不安全的SQL内容/,
      ],
      ["reset-standard-strings", "RESET standard_conforming_strings;\n", /不安全的SQL内容/],
      ["reset-all", "RESET ALL;\n", /不安全的SQL内容/],
      ["set-quoted-standard-strings-off", 'SET "standard_conforming_strings" = off;\n', /不安全的SQL内容/],
      ["set-local-quoted-standard-strings-off", "SET LOCAL \"standard_conforming_strings\" TO 'off';\n", /不安全的SQL内容/],
      ["set-session-quoted-standard-strings-off", "SET SESSION \"standard_conforming_strings\" = off;\n", /不安全的SQL内容/],
      ["set-default-standard-strings", "SET standard_conforming_strings = DEFAULT;\n", /不安全的SQL内容/],
      ["restrict-extra-arg", "\\restrict oldkey extra\n", /不安全的psql元命令/],
      ["restrict-inline", "SELECT 1 \\restrict oldkey\n", /不安全的psql元命令/],
      ["unrestrict-inline", "SELECT 1; \\unrestrict oldkey\n", /不安全的psql元命令/],
      ["restrict-combined-meta", "\\restrict oldkey; \\! id\n", /不安全的psql元命令/],
      ["copy-to-file", "COPY sample TO '/tmp/pwned';\n", /不安全的SQL内容/],
      ["copy-from-program-newline", "COPY sample FROM\nPROGRAM 'touch /tmp/pwned';\n", /不安全的SQL内容/],
      ["copy-end-then-meta", "COPY sample FROM stdin;\n1\n\\.\n\\! id\n", /不安全的psql元命令/],
      ["copy-end-spaces-then-sql", "COPY sample FROM stdin;\n1\n \\.\nCOPY sample FROM PROGRAM 'id';\n", /不安全的SQL内容/],
      ["create-procedure", "CREATE PROCEDURE evil() AS $$ SELECT 1 $$ LANGUAGE sql;\n", /不安全的SQL内容/],
      ["create-or-replace-procedure", "CREATE OR REPLACE PROCEDURE evil() AS $$ SELECT 1 $$ LANGUAGE sql;\n", /不安全的SQL内容/],
    ] as const) {
      const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `db-backup-admin-pg-${label}-`));
      try {
        const { pgDumpPath, zipPath, restoreCalled, signingPublicKeyPem } = await createPostgresRestoreFixture(tempDir, dumpContent, "18.7", sharedSigningKey);
        await assert.rejects(
          () =>
            restoreDatabaseFromBackup({
          acceptInstanceMismatchRisk: true,
              filePath: zipPath,
              config: { type: "postgres", host: "pg.local", port: 5432, username: "backup", password: "secret", database: "certd" },
              pgDumpPath,
              trustedSigningPublicKeys: [signingPublicKeyPem],
              logger,
            }),
          expected
        );
        assert.equal(fs.existsSync(restoreCalled), false, "恶意SQL不得交给psql执行");
      } finally {
        await fs.promises.rm(tempDir, { recursive: true, force: true });
      }
      }
    } finally {
      await fs.promises.rm(keyTempDir, { recursive: true, force: true });
    }
  });

  it("PostgreSQL恢复允许合法SQL、字符串和COPY数据中包含敏感关键字文本", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-pg-legit-"));
    try {
      const dumpContent = [
        "-- comment pg_read_file('/etc/passwd') COPY sample FROM PROGRAM 'id'",
        "SET statement_timeout = 0;",
        "SET standard_conforming_strings = on;",
        "CREATE TABLE sample(id INT PRIMARY KEY, val TEXT);",
        "INSERT INTO sample VALUES (1, 'SELECT pg_read_file(''/etc/passwd'')');",
        "COPY sample (id, val) FROM stdin;",
        "2\tCOPY sample FROM PROGRAM 'touch /tmp/pwned'; pg_read_file('/etc/passwd'); DO $$ EXECUTE 'x'; $$;",
        "3\t\\restrict oldkey",
        "4\t\\unrestrict oldkey",
        "\\.",
        "SELECT 'semicolon; inside string', $$CREATE FUNCTION evil()$$;",
        "",
      ].join("\n");
      const { pgDumpPath, zipPath, restoreCalled, signingPublicKeyPem } = await createPostgresRestoreFixture(tempDir, dumpContent);
      await restoreDatabaseFromBackup({
          acceptInstanceMismatchRisk: true,
        filePath: zipPath,
        config: { type: "postgres", host: "pg.local", port: 5432, username: "backup", password: "secret", database: "certd" },
        pgDumpPath,
        trustedSigningPublicKeys: [signingPublicKeyPem],
        logger,
      });
      assert.equal(fs.existsSync(restoreCalled), true, "合法SQL应正常交给psql执行");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("PostgreSQL恢复统一重写旧restrict/unrestrict并保留COPY数据中的元命令文本", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-pg-restrict-rewrite-"));
    try {
      const binDir = path.join(tempDir, "bin");
      await fs.promises.mkdir(binDir);
      const copiedDump = path.join(tempDir, "psql-input.sql");
      const pgDumpPath = path.join(binDir, "pg_dump");
      await fs.promises.writeFile(pgDumpPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const psqlScript = `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "psql (PostgreSQL) 18.7)"
  exit 0
fi
for arg in "$@"; do
  case "$arg" in
    --file=*) cp "\${arg#--file=}" "${copiedDump}" ;;
  esac
done
`;
      await fs.promises.writeFile(path.join(binDir, "psql"), psqlScript, { mode: 0o755 });
      const dumpPath = path.join(tempDir, "source.sql");
      const dumpContent = [
        "\\restrict oldkey-oldkey",
        "SET statement_timeout = 0;",
        "CREATE TABLE sample(id INT, val TEXT);",
        "COPY sample (id, val) FROM stdin;",
        "1\t\\restrict not-a-psql-command-in-data",
        "2\t\\unrestrict also-data",
        "\\.",
        "\\unrestrict oldkey-oldkey",
        "",
      ].join("\n");
      await fs.promises.writeFile(dumpPath, dumpContent);
      const zipPath = path.join(tempDir, "backup.zip");
      const signingKey = await createTestSigningKey(tempDir);
      await createBackupArchive({
        dumpPath,
        dumpFilename: "Certd_db_backup_PostgreSQL.sql",
        dbType: "postgres",
        outputZipPath: zipPath,
        withUpload: false,
        signingKey,
        logger,
      });
      await restoreDatabaseFromBackup({
        acceptInstanceMismatchRisk: true,
        filePath: zipPath,
        config: { type: "postgres", host: "pg.local", port: 5432, username: "backup", password: "secret", database: "certd" },
        pgDumpPath,
        trustedSigningPublicKeys: [signingKey.publicKeyPem],
        logger,
      });
      const restoredSql = await fs.promises.readFile(copiedDump, "utf8");
      const restrictLines = restoredSql.split("\n").filter(line => /^\\restrict\b|^\\unrestrict\b/.test(line));
      assert.equal(restrictLines.length, 2);
      const key = restrictLines[0].replace(/^\\restrict\s+/, "").trim();
      assert.ok(key.length >= 16);
      assert.equal(restrictLines[1], `\\unrestrict ${key}`);
      assert.equal(restoredSql.includes("oldkey-oldkey"), false);
      assert.ok(restoredSql.includes("1\t\\restrict not-a-psql-command-in-data"));
      assert.ok(restoredSql.includes("2\t\\unrestrict also-data"));
      assert.ok(restoredSql.includes("SET standard_conforming_strings = on;\n"));
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("RSA公钥加密失败降级时返回实际加密方式与降级标记，恢复前自动备份不允许降级", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-rsa-downgrade-test-"));
    try {
      const dbPath = path.join(tempDir, "source.sqlite");
      const backupDir = path.join(tempDir, "backups");
      const signingKey = await createTestSigningKey(tempDir);
      createSqliteDb(dbPath);
      const fallback = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: dbPath },
        backupDir,
        withUpload: false,
        backupKey: "not-a-valid-public-key",
        backupPassword: "fallback-password",
        signingKey,
        logger,
      });
      assert.equal(fallback.encryption, "password");
      assert.equal(fallback.encryptionRequested, "key");
      assert.equal(fallback.encryptionDowngraded, true);
      assert.ok(fallback.encryptionFallbackReason);
      assert.match(fallback.filename, /-encrypt\.zip$/);
      const listed = await listLocalBackupFiles({ backupDir });
      assert.equal(listed.files.find(file => file.name === fallback.filename)?.encryption, "password");

      await assert.rejects(
        () =>
          runLocalDatabaseBackup({
            config: { type: "sqlite", database: dbPath },
            backupDir,
            withUpload: false,
            backupKey: "not-a-valid-public-key",
            signingKey,
            logger,
          }),
        /公钥|RSA|key/i
      );
      const keyPair = generateBackupRsaKeyPair(2048);
      const normalKey = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: dbPath },
        backupDir,
        withUpload: false,
        backupKey: (await keyPair).publicKey,
        signingKey,
        logger,
      });
      assert.equal(normalKey.encryption, "key");
      assert.equal(normalKey.encryptionRequested, "key");
      assert.equal(normalKey.encryptionDowngraded, false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("PostgreSQL恢复要求psql 17.6以上版本以支持restrict限制", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-pg-old-version-"));
    try {
      const { pgDumpPath, zipPath, restoreCalled, signingPublicKeyPem } = await createPostgresRestoreFixture(tempDir, "CREATE TABLE t(id int);\n", "16.9");
      await assert.rejects(
        () =>
          restoreDatabaseFromBackup({
          acceptInstanceMismatchRisk: true,
            filePath: zipPath,
            config: { type: "postgres", host: "pg.local", port: 5432, username: "backup", password: "secret", database: "certd" },
            pgDumpPath,
            trustedSigningPublicKeys: [signingPublicKeyPem],
            logger,
          }),
        /psql 17\.6/
      );
      assert.equal(fs.existsSync(restoreCalled), false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("实例签名保护签名元数据，篡改、未信任公钥和未签名备份均禁止恢复", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-signature-test-"));
    try {
      const signingKey = createBackupSigningKey();
      const otherSigningKey = createBackupSigningKey();
      assert.notEqual(signingKey.keyId, otherSigningKey.keyId);

      const sourceDb = path.join(tempDir, "source.sqlite");
      const targetDb = path.join(tempDir, "target.sqlite");
      const backupDir = path.join(tempDir, "backups");
      createSqliteDb(sourceDb, "signed-db");
      execFileSync("sqlite3", [targetDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'old');"]);

      const signed = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: sourceDb },
        backupDir,
        withUpload: false,
        signingKey,
        logger,
      });
      const signedPreview: any = await previewBackupArchive({
        filePath: signed.path,
        filename: signed.filename,
        currentDbType: "sqlite",
        trustedSigningPublicKeys: [signingKey.publicKeyPem],
        logger,
      });
      assert.equal(signedPreview.signature.status, "valid");
      assert.equal(signedPreview.signature.verified, true);
      assert.match(signedPreview.signature.signer, /^CN=Certd Backup [0-9A-F]{8}$/);
      assert.equal(signedPreview.manifest.signature.algorithm, "RSA-SHA256");
      assert.equal(signedPreview.manifest.signature.signer, signedPreview.signature.signer);
      assert.equal(signedPreview.manifest.signature.key_id, signingKey.keyId);
      assert.ok(signedPreview.manifest.signature.signed_at);

      const untrustedPreview: any = await previewBackupArchive({
        filePath: signed.path,
        filename: signed.filename,
        currentDbType: "sqlite",
        trustedSigningPublicKeys: [],
        logger,
      });
      assert.equal(untrustedPreview.signature.status, "untrusted");
      assert.equal(untrustedPreview.signature.publicKeyPem, signingKey.publicKeyPem);
      assert.equal(untrustedPreview.signature.keyId, signingKey.keyId);
      assert.equal(untrustedPreview.signature.signer, signingKey.signer);
      assert.equal(untrustedPreview.signature.instanceId, signingKey.instanceId);
      await assert.rejects(
        () =>
          restoreDatabaseFromBackup({
          acceptInstanceMismatchRisk: true,
            filePath: signed.path,
            config: { type: "sqlite", database: targetDb },
            trustedSigningPublicKeys: [],
            logger,
          }),
        /公钥不受信任/
      );

      await restoreDatabaseFromBackup({
          acceptInstanceMismatchRisk: true,
        filePath: signed.path,
        config: { type: "sqlite", database: targetDb },
        trustedSigningPublicKeys: [signingKey.publicKeyPem],
        logger,
      });
      assert.equal(querySqlite(targetDb, "SELECT val FROM sample WHERE id=1"), "signed-db");

      const archive = await JSZip.loadAsync(await fs.promises.readFile(signed.path));
      const originalManifest = JSON.parse(await archive.file("manifest.json")!.async("string"));

      const metadataArchive = await JSZip.loadAsync(await fs.promises.readFile(signed.path));
      const metadataManifest = JSON.parse(await metadataArchive.file("manifest.json")!.async("string"));
      metadataManifest.signature.signed_at = "2099-01-01T00:00:00.000Z";
      metadataManifest.signature.signer = "CN=Attacker";
      metadataArchive.file("manifest.json", JSON.stringify(metadataManifest, null, 2));
      const metadataTamperedPath = path.join(tempDir, "metadata-tampered.zip");
      await fs.promises.writeFile(metadataTamperedPath, await metadataArchive.generateAsync({ type: "nodebuffer" }));
      const metadataPreview: any = await previewBackupArchive({
        filePath: metadataTamperedPath,
        filename: path.basename(metadataTamperedPath),
        currentDbType: "sqlite",
        trustedSigningPublicKeys: [signingKey.publicKeyPem],
        logger,
      });
      assert.equal(metadataPreview.signature.status, "invalid");
      await assert.rejects(
        () =>
          restoreDatabaseFromBackup({
          acceptInstanceMismatchRisk: true,
            filePath: metadataTamperedPath,
            config: { type: "sqlite", database: targetDb },
            trustedSigningPublicKeys: [signingKey.publicKeyPem],
            logger,
          }),
        /数字签名校验失败/
      );

      const tamperedManifest = JSON.parse(JSON.stringify(originalManifest));
      tamperedManifest.signature.value = Buffer.alloc(384, 1).toString("base64");
      archive.file("manifest.json", JSON.stringify(tamperedManifest, null, 2));
      const tamperedPath = path.join(tempDir, "tampered.zip");
      await fs.promises.writeFile(tamperedPath, await archive.generateAsync({ type: "nodebuffer" }));
      const tamperedPreview: any = await previewBackupArchive({
        filePath: tamperedPath,
        filename: path.basename(tamperedPath),
        currentDbType: "sqlite",
        trustedSigningPublicKeys: [signingKey.publicKeyPem],
        logger,
      });
      assert.equal(tamperedPreview.signature.status, "invalid");
      await assert.rejects(
        () =>
          restoreDatabaseFromBackup({
          acceptInstanceMismatchRisk: true,
            filePath: tamperedPath,
            config: { type: "sqlite", database: targetDb },
            trustedSigningPublicKeys: [signingKey.publicKeyPem],
            logger,
          }),
        /数字签名校验失败/
      );
      assert.equal(querySqlite(targetDb, "SELECT val FROM sample WHERE id=1"), "signed-db");

      const unsignedArchive = await JSZip.loadAsync(await fs.promises.readFile(signed.path));
      const unsignedManifest = JSON.parse(await unsignedArchive.file("manifest.json")!.async("string"));
      delete unsignedManifest.signature;
      unsignedArchive.file("manifest.json", JSON.stringify(unsignedManifest, null, 2));
      const unsignedPath = path.join(tempDir, "unsigned.zip");
      await fs.promises.writeFile(unsignedPath, await unsignedArchive.generateAsync({ type: "nodebuffer" }));
      const unsignedPreview: any = await previewBackupArchive({
        filePath: unsignedPath,
        filename: path.basename(unsignedPath),
        currentDbType: "sqlite",
        trustedSigningPublicKeys: [signingKey.publicKeyPem],
        logger,
      });
      assert.equal(unsignedPreview.signature.status, "unsigned");
      await assert.rejects(
        () =>
          restoreDatabaseFromBackup({
          acceptInstanceMismatchRisk: true,
            filePath: unsignedPath,
            config: { type: "sqlite", database: targetDb },
            trustedSigningPublicKeys: [signingKey.publicKeyPem],
            logger,
          }),
        /缺少数字签名/
      );
      assert.equal(querySqlite(targetDb, "SELECT val FROM sample WHERE id=1"), "signed-db");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  sqliteIt("恢复时上传文件默认解压到 upload-yyyymmdd，支持覆盖恢复 data/upload", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-admin-upload-restore-test-"));
    try {
      const sourceDb = path.join(tempDir, "source.sqlite");
      const targetDb = path.join(tempDir, "target.sqlite");
      const backupDir = path.join(tempDir, "backups");
      const uploadSrc = path.join(tempDir, "source-upload");
      const dataDir = path.join(tempDir, "data");
      createSqliteDb(sourceDb, "backup-db");
      execFileSync("sqlite3", [targetDb, "CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'old-db');"]);
      await fs.promises.mkdir(path.join(uploadSrc, "private"), { recursive: true });
      await fs.promises.writeFile(path.join(uploadSrc, "private", "a.txt"), "upload-file-a");
      await fs.promises.writeFile(path.join(uploadSrc, "root.txt"), "upload-root");
      const existingUploadDir = path.join(dataDir, "upload");
      await fs.promises.mkdir(path.join(existingUploadDir, "private"), { recursive: true });
      await fs.promises.writeFile(path.join(existingUploadDir, "private", "a.txt"), "old-upload-a");
      await fs.promises.writeFile(path.join(existingUploadDir, "root.txt"), "old-root");
      const signingKey = await createTestSigningKey(tempDir);

      const backup = await runLocalDatabaseBackup({
        config: { type: "sqlite", database: sourceDb },
        backupDir,
        uploadDir: uploadSrc,
        withUpload: true,
        signingKey,
        logger,
      });
      const uploadEntry = backup.filename;
      assert.ok(uploadEntry);

      const stagedResult: any = await restoreDatabaseFromBackup({
          acceptInstanceMismatchRisk: true,
        filePath: backup.path,
        config: { type: "sqlite", database: targetDb },
        dataDir,
        overwriteUploads: false,
        trustedSigningPublicKeys: [signingKey.publicKeyPem],
        logger,
      });
      assert.equal(stagedResult.uploads.mode, "staging");
      assert.equal(stagedResult.uploads.fileCount, 2);
      const stagedFolderName = path.basename(stagedResult.uploads.dir);
      assert.match(stagedFolderName, /^upload-\d{8}$/);
      assert.equal(await fs.promises.readFile(path.join(stagedResult.uploads.dir, "private", "a.txt"), "utf8"), "upload-file-a");
      assert.equal(await fs.promises.readFile(path.join(stagedResult.uploads.dir, "root.txt"), "utf8"), "upload-root");
      assert.equal(await fs.promises.readFile(path.join(existingUploadDir, "private", "a.txt"), "utf8"), "old-upload-a");
      assert.equal(await fs.promises.readFile(path.join(existingUploadDir, "root.txt"), "utf8"), "old-root");
      assert.equal(querySqlite(targetDb, "SELECT val FROM sample WHERE id=1"), "backup-db");

      const secondStagedResult: any = await restoreDatabaseFromBackup({
          acceptInstanceMismatchRisk: true,
        filePath: backup.path,
        config: { type: "sqlite", database: targetDb },
        dataDir,
        overwriteUploads: false,
        trustedSigningPublicKeys: [signingKey.publicKeyPem],
        logger,
      });
      assert.notEqual(secondStagedResult.uploads.dir, stagedResult.uploads.dir, "staging目录必须唯一，不得覆盖已有staging目录");
      assert.equal(fs.existsSync(path.join(stagedResult.uploads.dir, "private", "a.txt")), true);

      const overwriteResult: any = await restoreDatabaseFromBackup({
          acceptInstanceMismatchRisk: true,
        filePath: backup.path,
        config: { type: "sqlite", database: targetDb },
        dataDir,
        overwriteUploads: true,
        trustedSigningPublicKeys: [signingKey.publicKeyPem],
        logger,
      });
      assert.equal(overwriteResult.uploads.mode, "overwrite");
      assert.equal(overwriteResult.uploads.dir, existingUploadDir);
      assert.equal(await fs.promises.readFile(path.join(existingUploadDir, "private", "a.txt"), "utf8"), "upload-file-a");
      assert.equal(await fs.promises.readFile(path.join(existingUploadDir, "root.txt"), "utf8"), "upload-root");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});
