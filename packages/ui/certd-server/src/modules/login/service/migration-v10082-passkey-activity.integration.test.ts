import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DAY = 24 * 60 * 60 * 1000;

function rows() {
  const now = Date.now();
  const oldRegistered = now - 60 * DAY;
  const old = new Date(now - 60 * DAY);
  const recent = new Date(now - 2 * DAY);
  return { now, oldRegistered, old, recent };
}

describe("v10082 Passkey activity backfill real databases", () => {
  it("MySQL 实际执行：已使用/未使用/已有值语义一致", async function (this: any) {
    const url = process.env.CERTD_TEST_MYSQL_URL;
    if (!url) {
      return this.skip();
    }
    this.timeout(30000);
    const mysql: any = await import("mysql2/promise");
    const conn = await mysql.createConnection(url);
    try {
      await conn.query("DROP TEMPORARY TABLE IF EXISTS sys_passkey");
      await conn.query(`
        CREATE TEMPORARY TABLE sys_passkey (
          id integer PRIMARY KEY,
          registered_at bigint NOT NULL,
          create_time datetime NOT NULL,
          update_time datetime NOT NULL,
          last_used_at bigint NULL,
          last_active_at bigint NULL,
          disabled boolean NOT NULL DEFAULT 0
        )
      `);
      const { oldRegistered, old, recent } = rows();
      await conn.query("INSERT INTO sys_passkey (id, registered_at, create_time, update_time) VALUES (?, ?, ?, ?)", [1, oldRegistered, old, recent]);
      await conn.query("INSERT INTO sys_passkey (id, registered_at, create_time, update_time, last_used_at) VALUES (?, ?, ?, ?, ?)", [2, oldRegistered, old, recent, 111]);
      await conn.query("INSERT INTO sys_passkey (id, registered_at, create_time, update_time) VALUES (?, ?, ?, ?)", [3, oldRegistered, old, old]);
      await conn.query(fs.readFileSync(path.join(serverRoot, "db/migration-mysql/v10082__passkey_activity_backfill.sql"), "utf8"));

      const [used]: any = await conn.query("SELECT * FROM sys_passkey WHERE id = 1");
      assert.ok(used[0].last_used_at > 0);
      assert.ok(used[0].last_active_at > 0);
      const [existing]: any = await conn.query("SELECT * FROM sys_passkey WHERE id = 2");
      assert.equal(Number(existing[0].last_used_at), 111);
      const [unused]: any = await conn.query("SELECT * FROM sys_passkey WHERE id = 3");
      assert.equal(unused[0].last_used_at, null);
      assert.equal(Number(unused[0].last_active_at), oldRegistered);
    } finally {
      await conn.end();
    }
  });

  it("PostgreSQL 实际执行：已使用/未使用/已有值语义一致", async function (this: any) {
    const url = process.env.CERTD_TEST_PG_URL;
    if (!url) {
      return this.skip();
    }
    this.timeout(30000);
    const pg: any = await import("pg");
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await client.query("CREATE TEMP TABLE sys_passkey (id integer PRIMARY KEY, registered_at bigint NOT NULL, create_time timestamp NOT NULL, update_time timestamp NOT NULL, last_used_at bigint NULL, last_active_at bigint NULL, disabled boolean NOT NULL DEFAULT false)");
      const { oldRegistered, old, recent } = rows();
      await client.query("INSERT INTO sys_passkey (id, registered_at, create_time, update_time) VALUES ($1,$2,$3,$4)", [1, oldRegistered, old, recent]);
      await client.query("INSERT INTO sys_passkey (id, registered_at, create_time, update_time, last_used_at) VALUES ($1,$2,$3,$4,$5)", [2, oldRegistered, old, recent, 111]);
      await client.query("INSERT INTO sys_passkey (id, registered_at, create_time, update_time) VALUES ($1,$2,$3,$4)", [3, oldRegistered, old, old]);
      await client.query(fs.readFileSync(path.join(serverRoot, "db/migration-pg/v10082__passkey_activity_backfill.sql"), "utf8"));

      const used: any = await client.query("SELECT * FROM sys_passkey WHERE id = 1");
      assert.ok(Number(used.rows[0].last_used_at) > 0);
      assert.ok(Number(used.rows[0].last_active_at) > 0);
      const existing: any = await client.query("SELECT * FROM sys_passkey WHERE id = 2");
      assert.equal(Number(existing.rows[0].last_used_at), 111);
      const unused: any = await client.query("SELECT * FROM sys_passkey WHERE id = 3");
      assert.equal(unused.rows[0].last_used_at, null);
      assert.equal(Number(unused.rows[0].last_active_at), oldRegistered);
    } finally {
      await client.end();
    }
  });
});
