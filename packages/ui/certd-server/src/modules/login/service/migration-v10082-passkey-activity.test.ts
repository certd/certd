import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const migrationFile = path.join(serverRoot, "db/migration/v10082__passkey_activity_backfill.sql");
const dialectFiles = [
  migrationFile,
  path.join(serverRoot, "db/migration-mysql/v10082__passkey_activity_backfill.sql"),
  path.join(serverRoot, "db/migration-pg/v10082__passkey_activity_backfill.sql"),
];
const DAY = 24 * 60 * 60 * 1000;

describe("v10082 Passkey activity backfill", () => {
  it("三种数据库方言均包含活动时间回填", () => {
    for (const file of dialectFiles) {
      const sql = fs.readFileSync(file, "utf8");
      assert.match(sql, /last_used_at/);
      assert.match(sql, /last_active_at/);
      assert.match(sql, /update_time/);
    }
  });

  it("仅回填可证明成功认证的记录，且不覆盖已有活动时间", async function (this: any) {
    let db: Database.Database;
    try {
      db = new Database(":memory:");
    } catch {
      return this.skip();
    }
    try {
      db.exec(`
        CREATE TABLE sys_passkey (
          id integer PRIMARY KEY,
          registered_at integer NOT NULL,
          create_time datetime NOT NULL,
          update_time datetime NOT NULL,
          last_used_at bigint,
          last_active_at bigint,
          disabled boolean NOT NULL DEFAULT 0
        );
      `);
      const now = Date.now();
      const recent = new Date(now - 2 * DAY);
      const recentSql = recent.toISOString().slice(0, 19).replace("T", " ");
      const expectedRecent = Math.floor(recent.getTime() / 1000) * 1000;
      const oldRegistered = now - 60 * DAY;
      const oldCreate = new Date(now - 60 * DAY);
      const oldCreateSql = oldCreate.toISOString().slice(0, 19).replace("T", " ");

      db.prepare("INSERT INTO sys_passkey (id, registered_at, create_time, update_time) VALUES (?, ?, ?, ?)").run(1, oldRegistered, oldCreateSql, recentSql);
      db.prepare("INSERT INTO sys_passkey (id, registered_at, create_time, update_time, last_used_at) VALUES (?, ?, ?, ?, ?)").run(2, oldRegistered, oldCreateSql, recentSql, 111);
      db.prepare("INSERT INTO sys_passkey (id, registered_at, create_time, update_time, last_active_at, disabled) VALUES (?, ?, ?, ?, ?, ?)").run(3, oldRegistered, oldCreateSql, recentSql, 222, 1);
      // update_time 等于 create_time：无法证明成功认证，不能回填 last_used_at
      db.prepare("INSERT INTO sys_passkey (id, registered_at, create_time, update_time) VALUES (?, ?, ?, ?)").run(4, oldRegistered, oldCreateSql, oldCreateSql);

      db.exec(fs.readFileSync(migrationFile, "utf8"));

      const row1: any = db.prepare("SELECT * FROM sys_passkey WHERE id = 1").get();
      assert.equal(row1.last_used_at, expectedRecent);
      assert.equal(row1.last_active_at, expectedRecent);
      assert.ok(row1.last_active_at > now - 30 * DAY, "升级后旧Passkey不能因注册时间超过30天被误停用");

      const row2: any = db.prepare("SELECT * FROM sys_passkey WHERE id = 2").get();
      assert.equal(row2.last_used_at, 111, "已有last_used_at不能被覆盖");
      assert.equal(row2.last_active_at, 111, "last_active_at应从已有last_used_at初始化");

      const row3: any = db.prepare("SELECT * FROM sys_passkey WHERE id = 3").get();
      assert.equal(row3.last_active_at, 222, "已有last_active_at不能被覆盖");
      assert.equal(row3.disabled, 1, "迁移不能改变停用状态");

      const row4: any = db.prepare("SELECT * FROM sys_passkey WHERE id = 4").get();
      assert.equal(row4.last_used_at, null, "未使用过的Passkey不能被伪造成已使用");
      assert.equal(row4.last_active_at, oldRegistered, "生命周期起始时间应回退到注册时间");
      assert.ok(row4.last_active_at < now - 30 * DAY, "长期未使用的历史记录保持旧活动时间");
    } finally {
      db.close();
    }
  });
});
