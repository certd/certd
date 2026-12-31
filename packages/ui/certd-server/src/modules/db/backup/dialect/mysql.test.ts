import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import esmock from "esmock";
import type { DbBackupConfig } from "../common.js";

const logger = { info() {}, warn() {}, error() {} } as any;

describe("MySQL mysql2备份方言", () => {
  it("通过mysql2流式导出表结构和行数据，不调用数据库客户端", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-mysql-dialect-"));
    const outputPath = path.join(tempDir, "database.mysql.jsonl");
    const connectionCalls: string[] = [];
    const connection = {
      connect(callback: (error: Error | null) => void) {
        callback(null);
      },
      end(callback: (error?: Error) => void) {
        callback();
      },
      destroy() {},
      escapeId(value: string) {
        return `\`${value.replaceAll("`", "``")}\``;
      },
      query(query: string | { sql: string }, callback?: (error: Error | null, result: unknown) => void) {
        const sql = typeof query === "string" ? query : query.sql;
        connectionCalls.push(sql);
        if (sql === "SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'") {
          callback?.(null, [["sample"]]);
          return { stream: () => Readable.from([]) };
        }
        if (sql === "SHOW CREATE TABLE `sample`") {
          callback?.(null, [["sample", "CREATE TABLE `sample` (`id` int NOT NULL, `value` text)"]]);
          return { stream: () => Readable.from([]) };
        }
        if (sql === "SELECT * FROM `sample`") {
          return { stream: () => Readable.from([[1, "value"]]) };
        }
        callback?.(null, []);
        return { stream: () => Readable.from([]) };
      },
    };
    const { dumpMysql } = await esmock("./mysql.js", {
      mysql2: {
        default: {
          createConnection: () => connection,
        },
        createConnection: () => connection,
      },
    });
    try {
      const config: DbBackupConfig = { type: "mysql", database: "certd", host: "localhost", username: "certd" };
      await dumpMysql({ config, outputPath, tempDir, logger });
      const records = (await fs.promises.readFile(outputPath, "utf8"))
        .trim()
        .split("\n")
        .map(line => JSON.parse(line));
      assert.deepEqual(records[0], { type: "header", format: "certd-mysql2-jsonl", version: 1, database: "certd" });
      assert.deepEqual(records[1], { type: "table", name: "sample", createSql: "CREATE TABLE `sample` (`id` int NOT NULL, `value` text)" });
      assert.deepEqual(records[2], { type: "row", table: "sample", values: [1, "value"] });
      assert.equal(connectionCalls.includes("SELECT * FROM `sample`"), true);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("只恢复已识别的JSONL格式并用mysql2绑定行值", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-restore-mysql-dialect-"));
    const dumpPath = path.join(tempDir, "database.mysql.jsonl");
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const connection = {
      connect(callback: (error: Error | null) => void) {
        callback(null);
      },
      end(callback: (error?: Error) => void) {
        callback();
      },
      destroy() {},
      escapeId(value: string) {
        return `\`${value.replaceAll("`", "``")}\``;
      },
      query(query: string | { sql: string }, callback?: (error: Error | null, result: unknown) => void) {
        const sql = typeof query === "string" ? query : query.sql;
        queries.push({ sql });
        if (sql === "SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'") {
          callback?.(null, [["sample"], ["target_only"]]);
          return { stream: () => Readable.from([]) };
        }
        callback?.(null, []);
        return { stream: () => Readable.from([]) };
      },
      execute(query: { sql: string }, values: unknown[], callback: (error: Error | null) => void) {
        queries.push({ sql: query.sql, values });
        callback(null);
      },
    };
    const { restoreMysql } = await esmock("./mysql.js", {
      mysql2: {
        default: {
          createConnection: () => connection,
        },
        createConnection: () => connection,
      },
    });
    try {
      const records = [
        { type: "header", format: "certd-mysql2-jsonl", version: 1, database: "source" },
        { type: "table", name: "sample", createSql: "CREATE TABLE `sample` (`id` int NOT NULL, `value` blob)" },
        { type: "row", table: "sample", values: [1, { $certdType: "buffer", base64: "AQID" }] },
      ];
      await fs.promises.writeFile(dumpPath, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
      const config: DbBackupConfig = { type: "mysql", database: "target", host: "localhost", username: "certd" };
      await restoreMysql({ dumpPath, config, tempDir, logger });
      assert.ok(queries.some(query => query.sql === "DROP TABLE IF EXISTS `target_only`"));
      const insert = queries.find(query => query.sql.startsWith("INSERT INTO `sample`"));
      assert.ok(insert);
      assert.equal(insert.sql, "INSERT INTO `sample` VALUES (?,?)");
      assert.deepEqual(insert.values, [1, Buffer.from([1, 2, 3])]);
      const queryCount = queries.length;
      await fs.promises.writeFile(dumpPath, "CREATE TABLE sample (id int);\n");
      await assert.rejects(() => restoreMysql({ dumpPath, config, tempDir, logger }), /MySQL备份第1行格式无效/);
      assert.equal(queries.length, queryCount);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("连接失败时显示诊断原因并遮盖数据库密码", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-mysql-error-"));
    const outputPath = path.join(tempDir, "database.mysql.jsonl");
    const connection = {
      connect(callback: (error: Error | null) => void) {
        callback(new Error("Access denied secret-password"));
      },
      destroy() {},
    };
    const { dumpMysql } = await esmock("./mysql.js", {
      mysql2: {
        default: {
          createConnection: () => connection,
        },
        createConnection: () => connection,
      },
    });
    try {
      const config: DbBackupConfig = { type: "mysql", database: "certd", password: "secret-password" };
      await assert.rejects(() => dumpMysql({ config, outputPath, tempDir, logger }), /MySQL数据库连接失败：Access denied \*\*\*/);
      assert.equal(fs.existsSync(outputPath), false);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});
