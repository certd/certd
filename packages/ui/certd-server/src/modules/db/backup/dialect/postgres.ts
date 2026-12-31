import fs from "node:fs";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { addAbortSignal } from "node:stream";
import { Client } from "pg";
import { DbBackupUserError, resolveSslConfig, type DbBackupConfig, type DbBackupDumpOptions } from "../common.js";
import { buildDatabaseSummaryQuery, emptyDatabaseSummary, parseDatabaseSummaryColumns } from "./summary.js";
import type { CollectDatabaseSummaryOptions, DatabaseBackupDialect, DatabaseRestoreDialect, DatabaseRestoreOptions } from "./types.js";

const POSTGRES_DUMP_FORMAT = "certd-postgres-jsonl";
const POSTGRES_DUMP_VERSION = 2;
const POSTGRES_FETCH_SIZE = 500;
const POSTGRES_INSERT_BATCH_SIZE = 100;
const DEFAULT_POSTGRES_TIMEOUT_MS = 30 * 60 * 1000;

type PgQueryResult = {
  rows: unknown[][] | Record<string, unknown>[];
};

type PgClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  on(event: "error", listener: (error: Error) => void): void;
  query(query: { text: string; values: unknown[]; rowMode?: "array"; query_timeout?: number; queryMode: "extended" }): Promise<PgQueryResult>;
};

type PgClientOptions = {
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database: string;
  connectionTimeoutMillis: number;
  statement_timeout: number;
  options: string;
  types: { getTypeParser(oid: number, format?: string): (value: string) => string };
  ssl?: {
    ca?: string;
    cert?: string;
    key?: string;
    rejectUnauthorized: boolean;
    checkServerIdentity?: () => undefined;
  };
};

type PostgresColumn = {
  name: string;
  dataType: string;
  notNull: "t" | "f";
  identity: "" | "a" | "d";
  generated: "" | "s" | "v";
  defaultExpr: string | null;
};

type PostgresDumpRecord =
  | { type: "header"; format: typeof POSTGRES_DUMP_FORMAT; version: typeof POSTGRES_DUMP_VERSION; schema: string }
  | ({ type: "table" } & PostgresTable)
  | { type: "constraint"; schema: string; table: string; name: string; definition: string }
  | { type: "index"; schema: string; table: string; name: string; createSql: string }
  | { type: "row"; table: string; values: Array<string | null> };

type PostgresSequenceOptions = {
  start: string;
  increment: string;
  min: string;
  max: string;
  cache: string;
  cycle: boolean;
};

type PostgresSerialSequence = PostgresSequenceOptions & {
  name: string;
  dataType: "smallint" | "integer" | "bigint";
};

type PostgresSequenceState = {
  column: string;
  lastValue: string;
  isCalled: boolean;
  serial?: PostgresSerialSequence;
};

type PostgresTable = {
  schema: string;
  name: string;
  createSql: string;
  sequences: PostgresSequenceState[];
  columns: string[];
};

function quoteIdentifier(value: string) {
  return `"${value.replaceAll('"', '""')}"`;
}

function qualifiedTable(schema: string, table: string) {
  return `${quoteIdentifier(schema)}.${quoteIdentifier(table)}`;
}

function asError(error: unknown) {
  return error instanceof Error ? error : new Error(String(error));
}

function userFacingPostgresError(error: unknown, config: DbBackupConfig, operation: string) {
  let message = asError(error).message;
  if (config.password) {
    message = message.replaceAll(config.password, "***");
  }
  return new DbBackupUserError(`PostgreSQL数据库${operation}失败：${message}`);
}

function createRemainingTimeout(timeoutMs: number | undefined, operation: string) {
  const effectiveTimeout = timeoutMs === undefined ? DEFAULT_POSTGRES_TIMEOUT_MS : timeoutMs;
  const deadline = effectiveTimeout > 0 ? Date.now() + effectiveTimeout : null;
  return () => {
    if (deadline === null) {
      return undefined;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`PostgreSQL数据库${operation}超时`);
    }
    return remaining;
  };
}

async function createPostgresClient(opts: { config: DbBackupConfig; tempDir: string; timeoutMs?: number; signal?: AbortSignal }): Promise<PgClient> {
  if (opts.signal?.aborted) {
    throw new Error("数据库操作已取消");
  }
  const ssl = await resolveSslConfig(opts.config.ssl, opts.tempDir);
  if (opts.signal?.aborted) {
    throw new Error("数据库操作已取消");
  }
  const connectionTimeoutMillis = opts.timeoutMs && opts.timeoutMs > 0 ? Math.min(15000, opts.timeoutMs) : 15000;
  const clientOptions: PgClientOptions = {
    host: opts.config.host,
    port: opts.config.port,
    user: opts.config.username,
    password: opts.config.password,
    database: opts.config.database,
    connectionTimeoutMillis,
    statement_timeout: opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 0,
    options: "-c DateStyle=ISO,YMD -c IntervalStyle=postgres -c bytea_output=hex",
    types: { getTypeParser: () => (value: string) => value },
    ssl: ssl.enabled
      ? {
          ca: ssl.ca ? await fs.promises.readFile(ssl.ca, "utf8") : undefined,
          cert: ssl.cert ? await fs.promises.readFile(ssl.cert, "utf8") : undefined,
          key: ssl.key ? await fs.promises.readFile(ssl.key, "utf8") : undefined,
          rejectUnauthorized: ssl.rejectUnauthorized,
          checkServerIdentity: ssl.verifyIdentity ? undefined : () => undefined,
        }
      : undefined,
  };
  const client = new Client(clientOptions) as PgClient;
  // pg 会把空闲连接的故障作为事件上报，后续查询会返回连接错误。
  client.on("error", () => undefined);
  try {
    await client.connect();
    return client;
  } catch (error) {
    await client.end().catch(() => undefined);
    throw userFacingPostgresError(error, opts.config, "连接");
  }
}

async function queryPostgres(client: PgClient, text: string, values: unknown[] = [], timeoutMs?: number, rowMode?: "array") {
  // 扩展查询协议只允许一条 SQL，归档中的 DDL 也走同一协议。
  return await client.query({ text, values, rowMode, query_timeout: timeoutMs, queryMode: "extended" });
}

async function getCurrentSchema(client: PgClient, timeoutMs?: number) {
  const result = await queryPostgres(client, "SELECT current_schema() AS schema", [], timeoutMs);
  const [row] = result.rows as Array<{ schema: string | null }>;
  if (!row?.schema) {
    throw new Error("PostgreSQL未配置可用的默认schema");
  }
  return row.schema;
}

function createPostgresTableSql(schema: string, table: string, columns: PostgresColumn[], identityOptions: Map<string, string>) {
  const definitions = columns.map(column => {
    let definition = `${quoteIdentifier(column.name)} ${column.dataType}`;
    if (column.generated) {
      if (!column.defaultExpr) {
        throw new Error(`PostgreSQL生成列缺少表达式：${table}.${column.name}`);
      }
      const storage = column.generated === "s" ? "STORED" : "VIRTUAL";
      definition += ` GENERATED ALWAYS AS (${column.defaultExpr}) ${storage}`;
    } else if (column.identity) {
      const generation = column.identity === "a" ? "ALWAYS" : "BY DEFAULT";
      definition += ` GENERATED ${generation} AS IDENTITY (${identityOptions.get(column.name)})`;
    } else if (column.defaultExpr) {
      definition += ` DEFAULT ${column.defaultExpr}`;
    }
    if (column.notNull === "t") {
      definition += " NOT NULL";
    }
    return definition;
  });
  return `CREATE TABLE ${qualifiedTable(schema, table)} (${definitions.join(", ")})`;
}

async function getPostgresTables(client: PgClient, timeoutMs?: number) {
  const result = await queryPostgres(
    client,
    "SELECT c.oid, c.relname AS name, n.nspname AS schema FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema() AND c.relkind = 'r' ORDER BY c.relname",
    [],
    timeoutMs
  );
  return result.rows as Array<{ oid: string; name: string; schema: string }>;
}

async function getPostgresColumns(client: PgClient, tableOid: string, timeoutMs?: number) {
  const result = await queryPostgres(
    client,
    "SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS \"dataType\", a.attnotnull AS \"notNull\", a.attidentity AS identity, a.attgenerated AS generated, pg_get_expr(ad.adbin, ad.adrelid) AS \"defaultExpr\" FROM pg_attribute a LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum",
    [tableOid],
    timeoutMs
  );
  return result.rows as PostgresColumn[];
}

async function getPostgresConstraints(client: PgClient, tableOid: string, timeoutMs?: number) {
  const result = await queryPostgres(
    client,
    "SELECT conname AS name, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = $1 AND contype IN ('p', 'u', 'c', 'f', 'x') ORDER BY conname",
    [tableOid],
    timeoutMs
  );
  return result.rows as Array<{ name: string; definition: string }>;
}

function postgresSequenceOptions(sequence: PostgresSequenceOptions) {
  const cycle = sequence.cycle ? "CYCLE" : "NO CYCLE";
  return `START WITH ${sequence.start} INCREMENT BY ${sequence.increment} MINVALUE ${sequence.min} MAXVALUE ${sequence.max} CACHE ${sequence.cache} ${cycle}`;
}

async function getPostgresColumnSequence(client: PgClient, table: string, column: string, remainingTimeout: () => number | undefined) {
  const result = await queryPostgres(
    client,
    `SELECT n.nspname AS schema, c.relname AS name, format_type(s.seqtypid, NULL) AS "dataType", s.seqstart AS start, s.seqincrement AS increment,
        s.seqmin AS min, s.seqmax AS max, s.seqcache AS cache, s.seqcycle AS cycle
      FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE s.seqrelid = pg_get_serial_sequence($1, $2)::regclass`,
    [table, column],
    remainingTimeout()
  );
  type SequenceRow = Omit<PostgresSerialSequence, "cycle"> & { schema: string; cycle: "t" | "f" };
  const [sequence] = result.rows as SequenceRow[];
  if (!sequence) {
    return undefined;
  }
  const { schema, cycle, ...definition } = sequence;
  const name = qualifiedTable(schema, definition.name);
  const stateResult = await queryPostgres(client, `SELECT last_value, is_called FROM ${name}`, [], remainingTimeout());
  const [state] = stateResult.rows as Array<{ last_value: string; is_called: "t" | "f" }>;
  return {
    name,
    definition: { ...definition, cycle: cycle === "t" },
    state: { column, lastValue: state.last_value, isCalled: state.is_called === "t" },
  };
}

async function getPostgresIndexes(client: PgClient, tableOid: string, timeoutMs?: number) {
  const result = await queryPostgres(
    client,
    "SELECT index_class.relname AS name, pg_get_indexdef(index_info.indexrelid) AS definition FROM pg_index index_info JOIN pg_class index_class ON index_class.oid = index_info.indexrelid LEFT JOIN pg_constraint constraint_info ON constraint_info.conindid = index_info.indexrelid AND constraint_info.conrelid = index_info.indrelid AND constraint_info.contype IN ('p', 'u', 'x') WHERE index_info.indrelid = $1 AND NOT index_info.indisprimary AND constraint_info.oid IS NULL ORDER BY index_class.relname",
    [tableOid],
    timeoutMs
  );
  return result.rows as Array<{ name: string; definition: string }>;
}

async function writePostgresRecord(stream: fs.WriteStream, record: PostgresDumpRecord) {
  if (stream.errored) {
    throw stream.errored;
  }
  if (!stream.write(`${JSON.stringify(record)}\n`)) {
    await once(stream, "drain");
  }
}

async function dumpPostgres(opts: DbBackupDumpOptions) {
  const remainingTimeout = createRemainingTimeout(opts.timeoutMs, "备份");
  const client = await createPostgresClient({ config: opts.config, tempDir: opts.tempDir, timeoutMs: remainingTimeout(), signal: opts.signal });
  const output = fs.createWriteStream(opts.outputPath, { flags: "wx", mode: 0o600 });
  let outputOpened = false;
  output.once("open", () => { outputOpened = true; });
  const outputClosed = new Promise<void>(resolve => output.once("close", resolve));
  const outputDone = new Promise<void>((resolve, reject) => {
    output.once("finish", resolve);
    output.once("error", reject);
  });
  void outputDone.catch(() => undefined);
  const abort = () => { void client.end().catch(() => undefined); };
  opts.signal?.addEventListener("abort", abort, { once: true });
  let transactionStarted = false;
  try {
    opts.signal?.throwIfAborted();
    await queryPostgres(client, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", [], remainingTimeout());
    transactionStarted = true;
    const schema = await getCurrentSchema(client, remainingTimeout());
    await writePostgresRecord(output, { type: "header", format: POSTGRES_DUMP_FORMAT, version: POSTGRES_DUMP_VERSION, schema });
    const tables = await getPostgresTables(client, remainingTimeout());
    // 让 PostgreSQL 在反编译 DDL 时为应用表及自定义类型保留 schema 限定。
    await queryPostgres(client, "SET LOCAL search_path = pg_catalog", [], remainingTimeout());
    await queryPostgres(client, "SET LOCAL quote_all_identifiers = on", [], remainingTimeout());
    for (const table of tables) {
      if (opts.signal?.aborted) {
        throw new Error("数据库备份已取消");
      }
      const columns = await getPostgresColumns(client, table.oid, remainingTimeout());
      const tableName = qualifiedTable(table.schema, table.name);
      const sequences: PostgresSequenceState[] = [];
      const identityOptions = new Map<string, string>();
      for (const column of columns) {
        if (column.generated || (!column.identity && !column.defaultExpr)) {
          continue;
        }
        const sequence = await getPostgresColumnSequence(client, tableName, column.name, remainingTimeout);
        if (!sequence) {
          if (column.identity) {
            throw new Error(`PostgreSQL标识列未找到序列：${tableName}.${column.name}`);
          }
          continue;
        }
        if (column.identity) {
          const options = postgresSequenceOptions(sequence.definition);
          identityOptions.set(column.name, `SEQUENCE NAME ${sequence.name} ${options}`);
          sequences.push(sequence.state);
        } else {
          sequences.push({ ...sequence.state, serial: sequence.definition });
        }
      }
      const createSql = createPostgresTableSql(table.schema, table.name, columns, identityOptions);
      const dataColumns = columns.filter(column => !column.generated).map(column => column.name);
      await writePostgresRecord(output, { type: "table", schema: table.schema, name: table.name, createSql, sequences, columns: dataColumns });
      const constraints = await getPostgresConstraints(client, table.oid, remainingTimeout());
      for (const constraint of constraints) {
        await writePostgresRecord(output, { type: "constraint", schema: table.schema, table: table.name, name: constraint.name, definition: constraint.definition });
      }
      const indexes = await getPostgresIndexes(client, table.oid, remainingTimeout());
      for (const index of indexes) {
        await writePostgresRecord(output, { type: "index", schema: table.schema, table: table.name, name: index.name, createSql: index.definition });
      }
      const projection = dataColumns.map(quoteIdentifier).join(", ");
      await queryPostgres(client, `DECLARE certd_backup_cursor NO SCROLL CURSOR FOR SELECT ${projection} FROM ${tableName}`, [], remainingTimeout());
      while (true) {
        if (opts.signal?.aborted) {
          throw new Error("数据库备份已取消");
        }
        const fetched = await queryPostgres(client, `FETCH FORWARD ${POSTGRES_FETCH_SIZE} FROM certd_backup_cursor`, [], remainingTimeout(), "array");
        const rows = fetched.rows as unknown[][];
        if (rows.length === 0) {
          break;
        }
        for (const row of rows) {
          const values = row.map(value => (value == null ? null : String(value)));
          await writePostgresRecord(output, { type: "row", table: table.name, values });
        }
      }
      await queryPostgres(client, "CLOSE certd_backup_cursor", [], remainingTimeout());
    }
    output.end();
    await outputDone;
    await queryPostgres(client, "COMMIT", [], remainingTimeout());
    transactionStarted = false;
  } catch (error) {
    output.destroy();
    await outputClosed;
    if (outputOpened) {
      await fs.promises.rm(opts.outputPath, { force: true }).catch(() => undefined);
    }
    if (transactionStarted && !opts.signal?.aborted) {
      await queryPostgres(client, "ROLLBACK", [], 5000).catch(() => undefined);
    }
    if (error instanceof DbBackupUserError) {
      throw error;
    }
    throw userFacingPostgresError(error, opts.config, "备份");
  } finally {
    opts.signal?.removeEventListener("abort", abort);
    if (!opts.signal?.aborted) {
      await client.end().catch(error => opts.logger.warn(`[db-backup] 关闭PostgreSQL连接失败：${asError(error).message}`));
    }
  }
}

async function collectPostgresSummary(opts: CollectDatabaseSummaryOptions) {
  const remainingTimeout = createRemainingTimeout(opts.timeoutMs ?? 30000, "摘要查询");
  const client = await createPostgresClient({ config: opts.config, tempDir: opts.tempDir, timeoutMs: remainingTimeout(), signal: opts.signal });
  try {
    const result = await queryPostgres(client, buildDatabaseSummaryQuery("postgres"), [], remainingTimeout(), "array");
    if (result.rows.length === 0) {
      return emptyDatabaseSummary();
    }
    return parseDatabaseSummaryColumns("postgres", result.rows[0] as unknown[]);
  } finally {
    await client.end().catch(error => opts.logger.warn(`[db-backup] 关闭PostgreSQL摘要连接失败：${asError(error).message}`));
  }
}

async function readPostgresDump(opts: DatabaseRestoreOptions, onRecord: (record: PostgresDumpRecord, lineNumber: number) => Promise<void>) {
  opts.signal?.throwIfAborted();
  const input = fs.createReadStream(opts.dumpPath, { encoding: "utf8" });
  if (opts.signal) {
    addAbortSignal(opts.signal, input);
  }
  const lines = createInterface({ input, crlfDelay: Infinity });
  let lineNumber = 0;
  try {
    for await (const line of lines) {
      opts.signal?.throwIfAborted();
      lineNumber++;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        if (lineNumber === 1) {
          throw new Error("PostgreSQL备份格式不受支持");
        }
        throw new Error(`PostgreSQL备份第${lineNumber}行格式无效`);
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`PostgreSQL备份第${lineNumber}行记录无效`);
      }
      await onRecord(value as PostgresDumpRecord, lineNumber);
    }
  } finally {
    lines.close();
    input.destroy();
  }
}

function isPostgresIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\0") && Buffer.byteLength(value) <= 63;
}

function isPostgresSequenceNumber(value: unknown): value is string {
  return typeof value === "string" && /^-?\d{1,19}$/.test(value);
}

function isPostgresSerialSequence(sequence: PostgresSerialSequence) {
  return sequence && isPostgresIdentifier(sequence.name) &&
    (sequence.dataType === "smallint" || sequence.dataType === "integer" || sequence.dataType === "bigint") &&
    typeof sequence.cycle === "boolean" &&
    [sequence.start, sequence.increment, sequence.min, sequence.max, sequence.cache].every(isPostgresSequenceNumber);
}

async function validatePostgresDump(opts: DatabaseRestoreOptions) {
  const tables = new Map<string, PostgresTable>();
  const structures: Array<Extract<PostgresDumpRecord, { type: "constraint" | "index" }>> = [];
  const foreignKeys: Array<Extract<PostgresDumpRecord, { type: "constraint" }>> = [];
  let schema: string | undefined;
  let rowTable: string | undefined;
  await readPostgresDump(opts, async (record, lineNumber) => {
    if (lineNumber === 1) {
      if (record.type !== "header" || record.format !== POSTGRES_DUMP_FORMAT || record.version !== POSTGRES_DUMP_VERSION || !isPostgresIdentifier(record.schema)) {
        throw new Error("PostgreSQL备份格式不受支持");
      }
      schema = record.schema;
      return;
    }
    if (record.type === "table") {
      if (
        !isPostgresIdentifier(record.name) || record.schema !== schema ||
        !Array.isArray(record.columns) || !record.columns.every(isPostgresIdentifier) || new Set(record.columns).size !== record.columns.length ||
        !Array.isArray(record.sequences) ||
        !record.sequences.every(sequence => sequence && record.columns.includes(sequence.column) &&
          isPostgresSequenceNumber(sequence.lastValue) && typeof sequence.isCalled === "boolean" &&
          (sequence.serial === undefined || isPostgresSerialSequence(sequence.serial))) ||
        typeof record.createSql !== "string" || !record.createSql.startsWith(`CREATE TABLE ${qualifiedTable(record.schema, record.name)} (`)
      ) {
        throw new Error(`PostgreSQL备份第${lineNumber}行表结构无效`);
      }
      if (tables.has(record.name)) {
        throw new Error(`PostgreSQL备份包含重复表定义：${record.name}`);
      }
      tables.set(record.name, record);
      rowTable = record.name;
      return;
    }
    if (record.type === "constraint") {
      if (!tables.has(record.table) || record.schema !== schema || !isPostgresIdentifier(record.name) ||
          typeof record.definition !== "string" || !/^(?:PRIMARY KEY|UNIQUE|CHECK|FOREIGN KEY|EXCLUDE)\b/.test(record.definition)) {
        throw new Error(`PostgreSQL备份第${lineNumber}行约束定义无效`);
      }
      if (record.definition.startsWith("FOREIGN KEY")) {
        foreignKeys.push(record);
      } else {
        structures.push(record);
      }
      return;
    }
    if (record.type === "index") {
      if (!tables.has(record.table) || record.schema !== schema || !isPostgresIdentifier(record.name) ||
          typeof record.createSql !== "string") {
        throw new Error(`PostgreSQL备份第${lineNumber}行索引定义无效`);
      }
      const indexPrefix = `INDEX ${quoteIdentifier(record.name)} ON ${qualifiedTable(record.schema, record.table)} USING `;
      if (!record.createSql.startsWith(`CREATE ${indexPrefix}`) && !record.createSql.startsWith(`CREATE UNIQUE ${indexPrefix}`)) {
        throw new Error(`PostgreSQL备份第${lineNumber}行索引定义无效`);
      }
      structures.push(record);
      return;
    }
    if (record.type === "row") {
      const table = tables.get(record.table);
      if (!table || record.table !== rowTable || !Array.isArray(record.values)) {
        throw new Error(`PostgreSQL备份第${lineNumber}行数据无对应表定义`);
      }
      if (record.values.length !== table.columns.length || record.values.some(value => value !== null && typeof value !== "string")) {
        throw new Error(`PostgreSQL备份第${lineNumber}行数据格式无效`);
      }
      return;
    }
    throw new Error(`PostgreSQL备份第${lineNumber}行包含未知记录类型`);
  });
  if (!schema) {
    throw new Error("PostgreSQL备份文件为空");
  }
  return { schema, tables, structures, foreignKeys };
}

async function insertPostgresRows(client: PgClient, table: PostgresTable, rows: Array<Array<string | null>>, timeoutMs?: number) {
  if (rows.length === 0) {
    return;
  }
  const target = qualifiedTable(table.schema, table.name);
  if (table.columns.length === 0) {
    for (const _row of rows) {
      await queryPostgres(client, `INSERT INTO ${target} DEFAULT VALUES`, [], timeoutMs);
    }
    return;
  }
  const rowPlaceholders = rows.map((row, rowIndex) => {
    const start = rowIndex * table.columns.length + 1;
    return `(${row.map((_value, columnIndex) => `$${start + columnIndex}`).join(",")})`;
  });
  const columns = table.columns.map(quoteIdentifier).join(",");
  const override = table.sequences.some(sequence => !sequence.serial) ? " OVERRIDING SYSTEM VALUE" : "";
  const values = rows.flat();
  await queryPostgres(client, `INSERT INTO ${target} (${columns})${override} VALUES ${rowPlaceholders.join(",")}`, values, timeoutMs);
}

async function restorePostgres(opts: DatabaseRestoreOptions) {
  const { schema, tables, structures, foreignKeys } = await validatePostgresDump(opts);
  const remainingTimeout = createRemainingTimeout(opts.timeoutMs, "恢复");
  const client = await createPostgresClient({ config: opts.config, tempDir: opts.tempDir, timeoutMs: remainingTimeout(), signal: opts.signal });
  const abort = () => { void client.end().catch(() => undefined); };
  opts.signal?.addEventListener("abort", abort, { once: true });
  let transactionStarted = false;
  try {
    opts.signal?.throwIfAborted();
    await queryPostgres(client, "BEGIN", [], remainingTimeout());
    transactionStarted = true;
    const targetSchema = await getCurrentSchema(client, remainingTimeout());
    if (schema !== targetSchema) {
      throw new Error(`备份schema（${schema}）与当前数据库默认schema（${targetSchema}）不一致`);
    }
    await queryPostgres(client, "SET LOCAL search_path = pg_catalog", [], remainingTimeout());
    const existingTables = await queryPostgres(client, "SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename", [schema], remainingTimeout());
    for (const row of existingTables.rows as Array<{ tablename: string }>) {
      await queryPostgres(client, `DROP TABLE IF EXISTS ${qualifiedTable(schema, row.tablename)} CASCADE`, [], remainingTimeout());
    }
    // SERIAL 的列默认值依赖独立序列，必须在创建任何表之前创建这些序列。
    for (const table of tables.values()) {
      for (const { serial } of table.sequences) {
        if (serial) {
          const name = qualifiedTable(schema, serial.name);
          const options = postgresSequenceOptions(serial);
          await queryPostgres(client, `CREATE SEQUENCE ${name} AS ${serial.dataType} ${options}`, [], remainingTimeout());
        }
      }
    }
    for (const table of tables.values()) {
      await queryPostgres(client, table.createSql, [], remainingTimeout());
      for (const { column, serial } of table.sequences) {
        if (serial) {
          const name = qualifiedTable(schema, serial.name);
          const owner = `${qualifiedTable(schema, table.name)}.${quoteIdentifier(column)}`;
          await queryPostgres(client, `ALTER SEQUENCE ${name} OWNED BY ${owner}`, [], remainingTimeout());
        }
      }
    }
    const addConstraint = async (record: Extract<PostgresDumpRecord, { type: "constraint" }>) => {
      const table = qualifiedTable(record.schema, record.table);
      await queryPostgres(client, `ALTER TABLE ${table} ADD CONSTRAINT ${quoteIdentifier(record.name)} ${record.definition}`, [], remainingTimeout());
    };
    let rowTable: PostgresTable | undefined;
    let rows: Array<Array<string | null>> = [];
    let pendingBytes = 0;
    const flushRows = async () => {
      if (rowTable && rows.length > 0) {
        await insertPostgresRows(client, rowTable, rows, remainingTimeout());
      }
      rows = [];
      pendingBytes = 0;
    };
    await readPostgresDump(opts, async record => {
      if (record.type === "table") {
        await flushRows();
        rowTable = tables.get(record.name);
      } else if (record.type === "row" && rowTable) {
        rows.push(record.values);
        pendingBytes += Buffer.byteLength(JSON.stringify(record.values));
        if (rows.length >= POSTGRES_INSERT_BATCH_SIZE || rows.length * rowTable.columns.length >= 60000 || pendingBytes >= 1024 * 1024) {
          await flushRows();
        }
      }
    });
    await flushRows();
    for (const record of structures) {
      if (record.type === "index") {
        await queryPostgres(client, record.createSql, [], remainingTimeout());
      } else {
        await addConstraint(record);
      }
    }
    for (const foreignKey of foreignKeys) {
      await addConstraint(foreignKey);
    }
    for (const table of tables.values()) {
      for (const sequence of table.sequences) {
        const tableName = qualifiedTable(table.schema, table.name);
        await queryPostgres(
          client,
          "SELECT setval(pg_get_serial_sequence($1, $2)::regclass, $3::bigint, $4::boolean)",
          [tableName, sequence.column, sequence.lastValue, sequence.isCalled],
          remainingTimeout()
        );
      }
    }
    await queryPostgres(client, "COMMIT", [], remainingTimeout());
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted && !opts.signal?.aborted) {
      await queryPostgres(client, "ROLLBACK", [], 5000).catch(() => undefined);
    }
    if (error instanceof DbBackupUserError) {
      throw error;
    }
    throw userFacingPostgresError(error, opts.config, "恢复");
  } finally {
    opts.signal?.removeEventListener("abort", abort);
    if (!opts.signal?.aborted) {
      await client.end().catch(error => opts.logger.warn(`[db-backup] 关闭PostgreSQL连接失败：${asError(error).message}`));
    }
  }
}

export const postgresBackup: DatabaseBackupDialect = {
  name: "postgres",
  types: ["postgres"],
  backup: dumpPostgres,
  collectSummary: collectPostgresSummary,
};

export const postgresRestore: DatabaseRestoreDialect = {
  name: "postgres",
  types: ["postgres"],
  restore: restorePostgres,
};
