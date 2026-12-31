import fs from "node:fs";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import * as mysql2 from "mysql2";
import type { ConnectionOptions } from "mysql2";
import type { DbBackupDumpOptions } from "../common.js";
import { DbBackupUserError, resolveSslConfig } from "../common.js";
import { buildDatabaseSummaryQuery, emptyDatabaseSummary, parseDatabaseSummaryColumns } from "./summary.js";
import type { CollectDatabaseSummaryOptions, DatabaseBackupDialect, DatabaseRestoreDialect, DatabaseRestoreOptions } from "./types.js";

const MYSQL_DUMP_FORMAT = "certd-mysql2-jsonl";
const MYSQL_DUMP_VERSION = 1;
const MYSQL_INSERT_BATCH_SIZE = 100;
const MYSQL_DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

type MysqlValue = null | string | number | boolean | { $certdType: "buffer"; base64: string };
type MysqlDumpRecord =
  | { type: "header"; format: typeof MYSQL_DUMP_FORMAT; version: typeof MYSQL_DUMP_VERSION; database: string }
  | { type: "table"; name: string; createSql: string }
  | { type: "row"; table: string; values: MysqlValue[] };

type MysqlClient = {
  connect(callback: (error: Error | null) => void): void;
  end(callback: (error?: Error) => void): void;
  destroy(): void;
  removeAbortListener(): void;
  escapeId(value: string, forbidQualified?: boolean): string;
  query(options: { sql: string; rowsAsArray?: boolean; timeout?: number }): { stream(options?: { highWaterMark?: number }): Readable & AsyncIterable<unknown> };
  query(options: { sql: string; timeout?: number }, callback: (error: Error | null, results: unknown) => void): unknown;
  execute(options: { sql: string; timeout?: number }, values: unknown[], callback: (error: Error | null) => void): unknown;
};

function asMysqlError(error: unknown) {
  return error instanceof Error ? error : new Error(String(error));
}

function createMysqlUserError(error: unknown, config: DbBackupDumpOptions["config"], operation: string) {
  let message = asMysqlError(error).message;
  if (config.password) {
    message = message.replaceAll(config.password, "***");
  }
  return new DbBackupUserError(`MySQL数据库${operation}失败：${message}`);
}

function createRemainingTimeout(timeoutMs: number | undefined, task: string) {
  const effectiveTimeout = timeoutMs === undefined ? MYSQL_DEFAULT_TIMEOUT_MS : timeoutMs;
  const deadline = effectiveTimeout > 0 ? Date.now() + effectiveTimeout : null;
  return () => {
    if (deadline === null) {
      return undefined;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`MySQL数据库${task}超时`);
    }
    return remaining;
  };
}

async function createMysqlClient(opts: { config: DbBackupDumpOptions["config"]; tempDir: string; timeoutMs?: number; signal?: AbortSignal }): Promise<MysqlClient> {
  if (opts.signal?.aborted) {
    throw new Error("数据库备份已取消");
  }
  const ssl = await resolveSslConfig(opts.config.ssl, opts.tempDir);
  if (opts.signal?.aborted) {
    throw new Error("数据库备份已取消");
  }
  const connectionOptions: ConnectionOptions = {
    host: opts.config.host,
    port: opts.config.port,
    socketPath: opts.config.socketPath,
    user: opts.config.username,
    password: opts.config.password,
    database: opts.config.database,
    charset: "utf8mb4",
    connectTimeout: opts.timeoutMs && opts.timeoutMs > 0 ? Math.min(15000, opts.timeoutMs) : 15000,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    jsonStrings: true,
    rowsAsArray: true,
    ssl: ssl.enabled
      ? {
          ca: ssl.ca ? await fs.promises.readFile(ssl.ca, "utf8") : undefined,
          cert: ssl.cert ? await fs.promises.readFile(ssl.cert, "utf8") : undefined,
          key: ssl.key ? await fs.promises.readFile(ssl.key, "utf8") : undefined,
          rejectUnauthorized: ssl.rejectUnauthorized,
          verifyIdentity: ssl.verifyIdentity,
        }
      : undefined,
  };
  const connection = mysql2.createConnection(connectionOptions) as unknown as MysqlClient;
  const abortConnection = () => connection.destroy();
  opts.signal?.addEventListener("abort", abortConnection, { once: true });
  connection.removeAbortListener = () => opts.signal?.removeEventListener("abort", abortConnection);
  try {
    await new Promise<void>((resolve, reject) => {
      connection.connect(error => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  } catch (error) {
    connection.removeAbortListener();
    connection.destroy();
    throw createMysqlUserError(error, opts.config, "连接");
  }
  return connection;
}

async function closeMysqlClient(connection: MysqlClient) {
  try {
    await new Promise<void>((resolve, reject) => {
      connection.end(error => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  } finally {
    connection.removeAbortListener();
  }
}

async function queryMysql(connection: MysqlClient, sql: string, timeoutMs?: number) {
  return await new Promise<unknown>((resolve, reject) => {
    connection.query({ sql, timeout: timeoutMs }, (error, result) => {
      if (error) {
        reject(error);
      } else {
        resolve(result);
      }
    });
  });
}

function serializeMysqlValue(value: unknown): MysqlValue {
  if (Buffer.isBuffer(value)) {
    return { $certdType: "buffer", base64: value.toString("base64") };
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value === null) {
    return null;
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("MySQL备份遇到无法序列化的数字字段值");
    }
    return value;
  }
  if (typeof value === "object") {
    const serialized = JSON.stringify(value);
    if (serialized !== undefined) {
      return serialized;
    }
  }
  throw new Error("MySQL备份遇到无法序列化的字段值");
}

function deserializeMysqlValue(value: MysqlValue): unknown {
  if (value && typeof value === "object" && !Array.isArray(value) && "$certdType" in value) {
    if (value.$certdType === "buffer" && typeof value.base64 === "string") {
      return Buffer.from(value.base64, "base64");
    }
    throw new Error("MySQL备份包含不支持的字段编码");
  }
  return value;
}

function writeRecord(stream: fs.WriteStream, record: MysqlDumpRecord) {
  const line = `${JSON.stringify(record)}\n`;
  if (stream.write(line)) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    stream.once("drain", resolve);
    stream.once("error", reject);
  });
}

async function listMysqlTables(connection: MysqlClient, timeoutMs?: number) {
  const result = (await queryMysql(connection, "SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'", timeoutMs)) as unknown[][];
  return result.map(row => String(row[0]));
}

async function checkMysqlTableEngines(opts: DbBackupDumpOptions, connection: MysqlClient) {
  const query = "SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' AND ENGINE IS NOT NULL AND ENGINE <> 'InnoDB'";
  let rows: unknown[][];
  try {
    rows = (await queryMysql(connection, query, opts.timeoutMs)) as unknown[][];
  } catch (error) {
    const detail = asMysqlError(error).message;
    if (/(ssl|tls|certificate|cert\b|handshake|cipher|verify)/i.test(detail)) {
      throw new Error(`检查MySQL表引擎时TLS/SSL连接失败，已终止备份：${detail}`);
    }
    if (/(ERROR 1045|Access denied for user)/i.test(detail)) {
      throw new Error(`检查MySQL表引擎时认证失败，已终止备份：${detail}`);
    }
    if (!opts.allowMysqlEngineCheckFailure) {
      throw new Error(`检查MySQL表引擎失败，无法确认备份一致性，已终止备份：${detail}`);
    }
    opts.logger.warn(`检查MySQL表引擎失败，已按配置显式允许跳过一致性检查继续备份：${detail}`);
    return;
  }
  const tables = rows.map(row => String(row[0])).filter(Boolean);
  if (tables.length === 0) {
    return;
  }
  const tableList = tables.slice(0, 10).join(", ");
  const message = `检测到非InnoDB表，mysql2的一致性快照无法保证这些表的数据一致性：${tableList}`;
  if (!opts.allowMysqlEngineCheckFailure) {
    throw new Error(`${message}；如确认可接受一致性风险，请显式开启“允许跳过MySQL一致性检查”`);
  }
  opts.logger.warn(`${message}；已按配置显式允许跳过一致性检查继续备份`);
}

async function showMysqlCreateTable(connection: MysqlClient, tableName: string, timeoutMs?: number) {
  const rows = (await queryMysql(connection, `SHOW CREATE TABLE ${connection.escapeId(tableName, true)}`, timeoutMs)) as unknown[][];
  const createSql = rows[0]?.[1];
  if (typeof createSql !== "string" || !/^CREATE TABLE\b/i.test(createSql.trim())) {
    throw new Error(`无法读取MySQL表结构：${tableName}`);
  }
  return createSql;
}

async function dumpMysql(opts: DbBackupDumpOptions) {
  const remainingTimeoutMs = createRemainingTimeout(opts.timeoutMs, "备份");
  const connection = await createMysqlClient({ config: opts.config, tempDir: opts.tempDir, timeoutMs: remainingTimeoutMs(), signal: opts.signal });
  const output = fs.createWriteStream(opts.outputPath, { flags: "wx", mode: 0o600 });
  const outputDone = new Promise<void>((resolve, reject) => {
    output.once("finish", resolve);
    output.once("error", reject);
  });
  void outputDone.catch(() => undefined);
  let transactionStarted = false;
  try {
    await queryMysql(connection, "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ", remainingTimeoutMs());
    await queryMysql(connection, "START TRANSACTION WITH CONSISTENT SNAPSHOT", remainingTimeoutMs());
    transactionStarted = true;
    await checkMysqlTableEngines({ ...opts, timeoutMs: remainingTimeoutMs() }, connection);
    await writeRecord(output, {
      type: "header",
      format: MYSQL_DUMP_FORMAT,
      version: MYSQL_DUMP_VERSION,
      database: opts.config.database,
    });
    const tables = await listMysqlTables(connection, remainingTimeoutMs());
    for (const tableName of tables) {
      if (opts.signal?.aborted) {
        throw new Error("数据库备份已取消");
      }
      const createSql = await showMysqlCreateTable(connection, tableName, remainingTimeoutMs());
      await writeRecord(output, { type: "table", name: tableName, createSql });
      const selectSql = `SELECT * FROM ${connection.escapeId(tableName, true)}`;
      const rows = connection.query({ sql: selectSql, rowsAsArray: true, timeout: remainingTimeoutMs() }).stream({ highWaterMark: 100 });
      for await (const rawRow of rows) {
        if (opts.signal?.aborted) {
          rows.destroy(new Error("数据库备份已取消"));
          throw new Error("数据库备份已取消");
        }
        const values = rawRow as unknown as unknown[];
        await writeRecord(output, { type: "row", table: tableName, values: values.map(serializeMysqlValue) });
      }
    }
    output.end();
    await outputDone;
    await queryMysql(connection, "COMMIT", remainingTimeoutMs());
    transactionStarted = false;
  } catch (error) {
    output.destroy();
    await fs.promises.rm(opts.outputPath, { force: true }).catch(() => undefined);
    if (transactionStarted) {
      await queryMysql(connection, "ROLLBACK", 5000).catch(() => undefined);
    }
    if (error instanceof DbBackupUserError) {
      throw error;
    }
    throw createMysqlUserError(error, opts.config, "备份");
  } finally {
    await closeMysqlClient(connection).catch(error => opts.logger.warn(`[db-backup] 关闭MySQL连接失败：${asMysqlError(error).message}`));
  }
}

async function readDumpRecords(dumpPath: string, onRecord: (record: MysqlDumpRecord, lineNumber: number) => Promise<void>) {
  const input = fs.createReadStream(dumpPath, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let lineNumber = 0;
  for await (const line of lines) {
    lineNumber++;
    if (!line) {
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      throw new Error(`MySQL备份第${lineNumber}行格式无效`);
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`MySQL备份第${lineNumber}行记录无效`);
    }
    await onRecord(value as MysqlDumpRecord, lineNumber);
  }
}

async function insertMysqlRows(connection: MysqlClient, tableName: string, rows: unknown[][], columnCount: number, timeoutMs?: number) {
  if (rows.length === 0) {
    return;
  }
  if (rows.some(row => row.length !== columnCount)) {
    throw new Error(`MySQL备份表数据列数不匹配：${tableName}`);
  }
  const oneRow = `(${new Array(columnCount).fill("?").join(",")})`;
  const values = rows.flat();
  const sql = `INSERT INTO ${connection.escapeId(tableName, true)} VALUES ${new Array(rows.length).fill(oneRow).join(",")}`;
  await new Promise<void>((resolve, reject) => {
    connection.execute({ sql, timeout: timeoutMs }, values, error => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

async function restoreMysql(opts: DatabaseRestoreOptions) {
  const remainingTimeoutMs = createRemainingTimeout(opts.timeoutMs, "恢复");
  const connection = await createMysqlClient({ config: opts.config, tempDir: opts.tempDir, timeoutMs: remainingTimeoutMs(), signal: opts.signal });
  const tables = new Map<string, { createSql: string; columnCount?: number }>();
  let headerSeen = false;
  let recordTable: string | undefined;
  try {
    await readDumpRecords(opts.dumpPath, async (record, lineNumber) => {
      if (lineNumber === 1) {
        if (record.type !== "header" || record.format !== MYSQL_DUMP_FORMAT || record.version !== MYSQL_DUMP_VERSION) {
          throw new Error("MySQL备份格式不受支持");
        }
        headerSeen = true;
        return;
      }
      if (record.type === "table") {
        if (!record.name || typeof record.name !== "string" || typeof record.createSql !== "string" || !/^CREATE TABLE\b/i.test(record.createSql.trim())) {
          throw new Error(`MySQL备份第${lineNumber}行表结构无效`);
        }
        if (tables.has(record.name)) {
          throw new Error(`MySQL备份包含重复表定义：${record.name}`);
        }
        tables.set(record.name, { createSql: record.createSql });
        recordTable = record.name;
        return;
      }
      if (record.type === "row") {
        if (!tables.has(record.table) || record.table !== recordTable || !Array.isArray(record.values)) {
          throw new Error(`MySQL备份第${lineNumber}行数据无对应表定义`);
        }
        for (const value of record.values) {
          deserializeMysqlValue(value);
        }
        const table = tables.get(record.table)!;
        table.columnCount ??= record.values.length;
        if (record.values.length !== table.columnCount) {
          throw new Error(`MySQL备份第${lineNumber}行数据列数不匹配`);
        }
        return;
      }
      throw new Error(`MySQL备份第${lineNumber}行包含未知记录类型`);
    });
    if (!headerSeen) {
      throw new Error("MySQL备份文件为空");
    }
    const existingTables = await listMysqlTables(connection, remainingTimeoutMs());
    await queryMysql(connection, "SET FOREIGN_KEY_CHECKS = 0", remainingTimeoutMs());
    await queryMysql(connection, "SET UNIQUE_CHECKS = 0", remainingTimeoutMs());
    await queryMysql(connection, "START TRANSACTION", remainingTimeoutMs());
    try {
      for (const tableName of existingTables) {
        await queryMysql(connection, `DROP TABLE IF EXISTS ${connection.escapeId(tableName, true)}`, remainingTimeoutMs());
      }
      for (const [tableName, table] of tables) {
        await queryMysql(connection, table.createSql, remainingTimeoutMs());
        opts.logger.info(`[db-backup] 已创建MySQL恢复表：${tableName}`);
      }
      await queryMysql(connection, "COMMIT", remainingTimeoutMs());
    } catch (error) {
      await queryMysql(connection, "ROLLBACK", 5000).catch(() => undefined);
      throw error;
    }
    let currentTable: string | undefined;
    let pendingRows: unknown[][] = [];
    let currentColumnCount = 0;
    let pendingBytes = 0;
    await queryMysql(connection, "START TRANSACTION", remainingTimeoutMs());
    try {
      await readDumpRecords(opts.dumpPath, async record => {
        if (record.type === "table") {
          if (pendingRows.length > 0 && currentTable) {
            await insertMysqlRows(connection, currentTable, pendingRows, currentColumnCount, remainingTimeoutMs());
          }
          currentTable = record.name;
          currentColumnCount = tables.get(record.name)?.columnCount ?? 0;
          pendingRows = [];
          pendingBytes = 0;
          return;
        }
        if (record.type !== "row") {
          return;
        }
        if (record.table !== currentTable) {
          throw new Error("MySQL备份表数据顺序无效");
        }
        pendingRows.push(record.values.map(deserializeMysqlValue));
        pendingBytes += Buffer.byteLength(JSON.stringify(record.values));
        if (pendingRows.length >= MYSQL_INSERT_BATCH_SIZE || pendingBytes >= 1024 * 1024) {
          await insertMysqlRows(connection, currentTable, pendingRows, currentColumnCount, remainingTimeoutMs());
          pendingRows = [];
          pendingBytes = 0;
        }
      });
      if (pendingRows.length > 0 && currentTable) {
        await insertMysqlRows(connection, currentTable, pendingRows, currentColumnCount, remainingTimeoutMs());
      }
      await queryMysql(connection, "COMMIT", remainingTimeoutMs());
    } catch (error) {
      await queryMysql(connection, "ROLLBACK", 5000).catch(() => undefined);
      throw error;
    }
    await queryMysql(connection, "SET FOREIGN_KEY_CHECKS = 1", remainingTimeoutMs());
    await queryMysql(connection, "SET UNIQUE_CHECKS = 1", remainingTimeoutMs());
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error("MySQL备份文件格式无效");
    }
    throw error;
  } finally {
    await closeMysqlClient(connection).catch(error => opts.logger.warn(`[db-backup] 关闭MySQL连接失败：${asMysqlError(error).message}`));
  }
}

async function collectMysqlSummary(opts: CollectDatabaseSummaryOptions) {
  const remainingTimeoutMs = createRemainingTimeout(opts.timeoutMs, "摘要查询");
  const connection = await createMysqlClient({ config: opts.config, tempDir: opts.tempDir, timeoutMs: remainingTimeoutMs(), signal: opts.signal });
  try {
    const result = (await queryMysql(connection, buildDatabaseSummaryQuery(opts.config.type), remainingTimeoutMs())) as unknown[][];
    if (result.length === 0) {
      return emptyDatabaseSummary();
    }
    return parseDatabaseSummaryColumns(opts.config.type, result[0]);
  } finally {
    await closeMysqlClient(connection).catch(error => opts.logger.warn(`[db-backup] 关闭MySQL摘要连接失败：${asMysqlError(error).message}`));
  }
}

export const mysqlBackup: DatabaseBackupDialect = {
  name: "mysql",
  types: ["mysql", "mariadb"],
  backup: dumpMysql,
  collectSummary: collectMysqlSummary,
};

export const mysqlRestore: DatabaseRestoreDialect = {
  name: "mysql",
  types: ["mysql", "mariadb"],
  restore: restoreMysql,
};

export { dumpMysql, restoreMysql };
