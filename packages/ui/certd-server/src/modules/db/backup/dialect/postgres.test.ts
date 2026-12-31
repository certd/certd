import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import esmock from "esmock";
import type { DbBackupConfig } from "../common.js";

const logger = { info() {}, warn() {}, error() {} } as any;

describe("PostgreSQL pg驱动备份方言", () => {
  it("流式导出表结构、约束、索引和数据，不调用系统客户端", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-postgres-dialect-"));
    const outputPath = path.join(tempDir, "database.postgres.jsonl");
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    const client = {
      async connect() {},
      async end() {},
      on() {},
      async query(query: string | { text: string; values?: unknown[] }) {
        const text = typeof query === "string" ? query : query.text;
        const values = typeof query === "string" ? undefined : query.values;
        calls.push({ text, values });
        if (text.includes("FROM pg_class c") && text.includes("relkind")) {
          return { rows: [{ oid: "10", name: "sample", schema: "public" }] };
        }
        if (text.includes("FROM pg_attribute a")) {
          return {
            rows: [
              { name: "id", dataType: "integer", notNull: "t", identity: "a", generated: "", defaultExpr: null },
              { name: "value", dataType: "text", notNull: "f", identity: "", generated: "", defaultExpr: null },
              { name: "derived", dataType: "text", notNull: "f", identity: "", generated: "s", defaultExpr: "lower(value)" },
            ],
          };
        }
        if (text.includes("FROM pg_constraint")) {
          return { rows: [{ name: "sample_pkey", definition: "PRIMARY KEY (id)" }] };
        }
        if (text.includes("FROM pg_index index_info")) {
          return { rows: [{ name: "index_sample_value", definition: 'CREATE INDEX "index_sample_value" ON "public"."sample" USING "btree" ("value")' }] };
        }
        if (text.includes("current_schema() AS schema")) {
          return { rows: [{ schema: "public" }] };
        }
        if (text.includes("FROM pg_sequence")) {
          return { rows: [{ schema: "public", name: "sample_id_seq", start: "1", increment: "1", min: "1", max: "2147483647", cache: "1", cycle: "f" }] };
        }
        if (text.includes("last_value, is_called")) {
          return { rows: [{ last_value: "30", is_called: "t" }] };
        }
        if (text.startsWith("FETCH FORWARD")) {
          if (calls.filter(call => call.text.startsWith("FETCH FORWARD")).length === 1) {
            return { rows: [[1, "first"], [2, null]] };
          }
          return { rows: [] };
        }
        return { rows: [] };
      },
    };
    const { postgresBackup } = await esmock("./postgres.js", {
      pg: { Client: class { constructor() { return client; } } },
    });
    try {
      const config: DbBackupConfig = { type: "postgres", database: "certd", host: "localhost", username: "certd" };
      await postgresBackup.backup({ config, outputPath, tempDir, logger });
      const records = (await fs.promises.readFile(outputPath, "utf8"))
        .trim()
        .split("\n")
        .map(line => JSON.parse(line));
      assert.deepEqual(records[0], { type: "header", format: "certd-postgres-jsonl", version: 1, schema: "public" });
      assert.match(records[1].createSql, /GENERATED ALWAYS AS IDENTITY \(SEQUENCE NAME "public"."sample_id_seq" .*\) NOT NULL/);
      assert.match(records[1].createSql, /"value" text,/);
      assert.match(records[1].createSql, /GENERATED ALWAYS AS \(lower\(value\)\) STORED/);
      assert.deepEqual(records[1].columns, ["id", "value"]);
      assert.deepEqual(records[1].sequences, [{ column: "id", lastValue: "30", isCalled: true }]);
      assert.match(calls.find(call => call.text.startsWith("DECLARE"))!.text, /SELECT "id", "value" FROM/);
      assert.equal(records[2].type, "constraint");
      assert.equal(records[3].type, "index");
      assert.deepEqual(records[4], { type: "row", table: "sample", values: ["1", "first"] });
      assert.deepEqual(records[5], { type: "row", table: "sample", values: ["2", null] });
      assert.equal(calls[0].text, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      assert.equal(calls.at(-1)?.text, "COMMIT");
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("恢复新格式并绑定行数据参数，拒绝旧pg_dump SQL", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-restore-postgres-dialect-"));
    const dumpPath = path.join(tempDir, "database.postgres.jsonl");
    const calls: Array<{ text: string; values?: unknown[]; queryMode?: string }> = [];
    let failInsert = false;
    const client = {
      async connect() {},
      async end() {},
      on() {},
      async query(query: string | { text: string; values?: unknown[]; queryMode?: string }) {
        const text = typeof query === "string" ? query : query.text;
        const values = typeof query === "string" ? undefined : query.values;
        calls.push({ text, values, queryMode: typeof query === "string" ? undefined : query.queryMode });
        if (text.includes("current_schema() AS schema")) {
          return { rows: [{ schema: "public" }] };
        }
        if (text.includes("FROM pg_tables")) {
          return { rows: [{ tablename: "old_table" }] };
        }
        if (failInsert && text.startsWith("INSERT INTO")) {
          throw new Error("invalid input syntax for type integer");
        }
        return { rows: [] };
      },
    };
    const { postgresRestore } = await esmock("./postgres.js", {
      pg: { Client: class { constructor() { return client; } } },
    });
    try {
      const config: DbBackupConfig = { type: "postgres", database: "certd", host: "localhost", username: "certd" };
      const records = [
        { type: "header", format: "certd-postgres-jsonl", version: 1, schema: "public" },
        { type: "table", schema: "public", name: "sample", createSql: 'CREATE TABLE "public"."sample" ("id" integer GENERATED ALWAYS AS IDENTITY NOT NULL, "value" text)', sequences: [{ column: "id", lastValue: "30", isCalled: true }], columns: ["id", "value"] },
        { type: "constraint", schema: "public", table: "sample", name: "sample_pkey", definition: "PRIMARY KEY (id)" },
        { type: "index", schema: "public", table: "sample", name: "index_sample_value", createSql: 'CREATE INDEX "index_sample_value" ON "public"."sample" USING "btree" ("value")' },
        { type: "row", table: "sample", values: ["1", "first"] },
        { type: "constraint", schema: "public", table: "sample", name: "sample_fk", definition: 'FOREIGN KEY (id) REFERENCES "public"."sample"(id)' },
      ];
      await fs.promises.writeFile(dumpPath, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
      await postgresRestore.restore({ dumpPath, config, tempDir, logger });
      const insert = calls.find(call => call.text.startsWith('INSERT INTO "public"."sample"'));
      assert.deepEqual(insert?.values, ["1", "first"]);
      assert.match(insert!.text, /\("id","value"\) OVERRIDING SYSTEM VALUE/);
      const ddl = calls.find(call => call.text.startsWith('CREATE TABLE "public"."sample"'));
      assert.equal(ddl?.queryMode, "extended");
      assert.ok(calls.findIndex(call => call.text.includes("FOREIGN KEY")) > calls.findIndex(call => call.text.includes("CREATE INDEX")));
      const sequenceSync = calls.find(call => call.text.includes("pg_get_serial_sequence"));
      assert.deepEqual(sequenceSync?.values, ['"public"."sample"', "id", "30", true]);
      assert.equal(calls.at(-1)?.text, "COMMIT");
      failInsert = true;
      await assert.rejects(() => postgresRestore.restore({ dumpPath, config, tempDir, logger }), /恢复失败：invalid input syntax/);
      assert.equal(calls.at(-1)?.text, "ROLLBACK");
      const queryCount = calls.length;
      await fs.promises.writeFile(dumpPath, "CREATE TABLE sample (id integer);\n");
      await assert.rejects(() => postgresRestore.restore({ dumpPath, config, tempDir, logger }), /PostgreSQL备份格式不受支持/);
      assert.equal(calls.length, queryCount);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});
