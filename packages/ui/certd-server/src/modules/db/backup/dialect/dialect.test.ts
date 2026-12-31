import assert from "node:assert/strict";
import { getBackupDialect, getRestoreDialect } from "./index.js";
import { resolveDatabaseDumpFilename } from "../restore.js";
import type { BackupManifest } from "../archive.js";

describe("数据库备份恢复方言注册表", () => {
  it("为SQLite、MySQL/MariaDB和PostgreSQL选择对应实现", async () => {
    assert.equal((await getBackupDialect("sqlite")).name, "sqlite");
    assert.equal((await getBackupDialect("mysql")).name, "mysql");
    assert.equal((await getBackupDialect("mariadb")).name, "mysql");
    assert.equal((await getBackupDialect("postgres")).name, "postgres");

    assert.equal((await getRestoreDialect("sqlite")).name, "sqlite");
    assert.equal((await getRestoreDialect("mysql")).name, "mysql");
    assert.equal((await getRestoreDialect("mariadb")).name, "mysql");
    assert.equal((await getRestoreDialect("postgres")).name, "postgres");
  });

  it("拒绝未注册的数据库类型", async () => {
    await assert.rejects(() => getBackupDialect("unknown" as never), /不支持的数据库类型/);
    await assert.rejects(() => getRestoreDialect("unknown" as never), /不支持的数据库类型/);
  });

  it("按数据库方言文件扩展名定位归档中的导出文件", () => {
    const manifest = {
      files: [{ name: "database.sql" }, { name: "database.mysql.jsonl" }, { name: "database.sqlite" }, { name: "database.postgres.jsonl" }],
    } as unknown as BackupManifest;
    assert.equal(resolveDatabaseDumpFilename(manifest, "mysql"), "database.mysql.jsonl");
    assert.equal(resolveDatabaseDumpFilename(manifest, "mariadb"), "database.mysql.jsonl");
    assert.equal(resolveDatabaseDumpFilename(manifest, "postgres"), "database.postgres.jsonl");
    const oldMysqlDump = { files: [{ name: "database.sql" }] } as unknown as BackupManifest;
    assert.equal(resolveDatabaseDumpFilename(oldMysqlDump, "mysql"), "database.sql");
    assert.equal(resolveDatabaseDumpFilename(oldMysqlDump, "postgres"), null);
  });
});
