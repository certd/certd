import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { ILogger } from "@certd/basic";

export type DbBackupType = "sqlite" | "mysql" | "mariadb" | "postgres";

export type DbBackupConfig = {
  type: DbBackupType;
  database: string;
  host?: string;
  port?: number;
  socketPath?: string;
  username?: string;
  password?: string;
  ssl?: unknown;
};

export type DbBackupDumpOptions = {
  config: DbBackupConfig;
  outputPath: string;
  tempDir: string;
  logger: ILogger;
};

export type NormalizedSslConfig = {
  enabled: boolean;
  rejectUnauthorized: boolean;
  verifyIdentity: boolean;
  ca?: string;
  cert?: string;
  key?: string;
};

type MysqlClientFlavor = "mysql" | "mariadb";

const MYSQL_CONNECTION_ENV_KEYS = ["MYSQL_PWD", "MYSQL_HOST", "MYSQL_TCP_PORT", "MYSQL_UNIX_PORT", "MYSQL_TEST_LOGIN_FILE"];

function isFalseValue(value: unknown) {
  return value === false || value === "false";
}

function isTrueValue(value: unknown) {
  return value === true || value === "true";
}

export function getDbBackupFileKind(type: DbBackupType) {
  return type;
}

export function resolveDbBackupType(rawType: unknown): DbBackupType {
  const type = String(rawType || "better-sqlite3")
    .trim()
    .toLowerCase();
  if (type === "better-sqlite3" || type === "sqlite" || type === "sqlite3") {
    return "sqlite";
  }
  if (type === "mysql") {
    return "mysql";
  }
  if (type === "mariadb") {
    return "mariadb";
  }
  if (type === "postgres" || type === "postgresql") {
    return "postgres";
  }
  throw new Error(`当前数据库类型不支持自动备份：${type}`);
}

export function normalizeDbBackupConfig(opts: {
  rawConfig: Record<string, any> | undefined;
  fallbackType?: string;
  env?: NodeJS.ProcessEnv;
}): DbBackupConfig {
  const rawConfig = opts.rawConfig || {};
  const env = opts.env || process.env;
  const getValue = (key: string, envKey: string) => {
    const value = rawConfig[key];
    if (value !== undefined && value !== null && value !== "") {
      return value;
    }
    return env[envKey];
  };

  const rawType = getValue("type", "certd_typeorm_dataSource_default_type") || opts.fallbackType || "better-sqlite3";
  const type = resolveDbBackupType(rawType);
  const rawDatabase = getValue("database", "certd_typeorm_dataSource_default_database");
  let database = "";
  if (rawDatabase !== undefined && rawDatabase !== null && String(rawDatabase).trim() !== "") {
    database = String(rawDatabase);
  } else if (type === "sqlite") {
    database = "./data/db.sqlite";
  } else {
    throw new Error("当前数据库配置缺少 database，无法自动备份");
  }

  if (type === "sqlite") {
    return { type, database };
  }

  const rawPort = getValue("port", "certd_typeorm_dataSource_default_port");
  let port: number | undefined;
  if (rawPort !== undefined && rawPort !== null && String(rawPort).trim() !== "") {
    const parsedPort = Number(rawPort);
    if (!Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > 65535) {
      throw new Error(`数据库端口配置无效：${rawPort}`);
    }
    port = parsedPort;
  }

  return {
    type,
    database,
    host: getValue("host", "certd_typeorm_dataSource_default_host"),
    port,
    socketPath: rawConfig.socketPath,
    username: getValue("username", "certd_typeorm_dataSource_default_username"),
    password: getValue("password", "certd_typeorm_dataSource_default_password"),
    ssl: rawConfig.ssl,
  };
}

export async function createDatabaseDump(opts: DbBackupDumpOptions): Promise<void> {
  const { config } = opts;
  if (config.type === "sqlite") {
    await dumpSqlite(opts);
  } else if (config.type === "mysql" || config.type === "mariadb") {
    await dumpMysql(opts);
  } else if (config.type === "postgres") {
    await dumpPostgres(opts);
  } else {
    throw new Error(`当前数据库类型不支持自动备份：${(config as any).type}`);
  }
  await assertDumpGenerated(opts.outputPath, config.type);
}

async function dumpSqlite(opts: DbBackupDumpOptions) {
  const dbPath = opts.config.database;
  if (!dbPath || dbPath === ":memory:") {
    throw new Error("SQLite数据库路径未配置或为内存数据库，无法备份");
  }
  if (!fs.existsSync(dbPath)) {
    throw new Error(`SQLite数据库文件不存在：${dbPath}`);
  }
  await fs.promises.copyFile(dbPath, opts.outputPath);
}

async function assertDumpGenerated(outputPath: string, type: DbBackupType) {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(outputPath);
  } catch (e) {
    throw new Error(`${type} 数据库备份未生成备份文件`);
  }
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`${type} 数据库备份文件为空`);
  }
}

async function dumpMysql(opts: DbBackupDumpOptions) {
  const { config, outputPath, tempDir, logger } = opts;
  const candidates = config.type === "mariadb" ? ["mariadb-dump", "mysqldump"] : ["mysqldump", "mariadb-dump"];
  const env = buildMysqlDumpEnv(config);
  let missingCommands: string[] = [];
  for (const cmd of candidates) {
    let flavor: MysqlClientFlavor;
    try {
      flavor = await detectMysqlClientFlavor(cmd, env, logger);
    } catch (e) {
      if (isCommandNotFound(e)) {
        missingCommands.push(cmd);
        continue;
      }
      throw e;
    }

    const ssl = await resolveSslConfig(config.ssl, tempDir);
    const args = buildMysqlDumpArgs({ config, outputPath, flavor, ssl });
    await runProcess({ cmd, args, env, logger });
    return;
  }
  throw new Error(`未找到可用的 MySQL 备份命令（${candidates.join(" / ")}），请先安装 MySQL/MariaDB 客户端`);
}

async function dumpPostgres(opts: DbBackupDumpOptions) {
  const { config, outputPath, tempDir, logger } = opts;
  const ssl = await resolveSslConfig(config.ssl, tempDir);
  const args = buildPgDumpArgs({ config, outputPath });
  const env = buildPgDumpEnv({ config, ssl });
  try {
    await runProcess({ cmd: "pg_dump", args, env, logger });
  } catch (e) {
    if (isCommandNotFound(e)) {
      throw new Error("未找到 pg_dump 命令，请先安装 PostgreSQL 客户端后重试");
    }
    throw e;
  }
}

async function detectMysqlClientFlavor(cmd: string, env: NodeJS.ProcessEnv, logger: ILogger): Promise<MysqlClientFlavor> {
  const result = await runProcess({
    cmd,
    args: ["--no-defaults", "--version"],
    env,
    logger,
    captureStdout: true,
  });
  const versionText = `${result.stdout}\n${result.stderr}`;
  if (/mariadb/i.test(versionText)) {
    return "mariadb";
  }
  return "mysql";
}

export function buildMysqlDumpArgs(opts: {
  config: DbBackupConfig;
  outputPath: string;
  flavor: MysqlClientFlavor;
  ssl: NormalizedSslConfig;
}): string[] {
  const { config, outputPath, flavor, ssl } = opts;
  const args = [
    "--no-defaults",
    "--single-transaction",
    "--quick",
    "--no-tablespaces",
    "--default-character-set=utf8mb4",
    `--result-file=${outputPath}`,
  ];
  if (config.socketPath) {
    args.push(`--socket=${config.socketPath}`);
  } else {
    args.push("--protocol=TCP");
    if (config.host) {
      args.push(`--host=${config.host}`);
    }
    if (config.port) {
      args.push(`--port=${config.port}`);
    }
  }
  if (config.username) {
    args.push(`--user=${config.username}`);
  }
  appendMysqlSslArgs(args, flavor, ssl);
  args.push(config.database);
  return args;
}

function appendMysqlSslArgs(args: string[], flavor: MysqlClientFlavor, ssl: NormalizedSslConfig) {
  if (!ssl.enabled) {
    if (flavor === "mariadb") {
      args.push("--skip-ssl");
    } else {
      args.push("--ssl-mode=DISABLED");
    }
    return;
  }
  if (flavor === "mariadb") {
    args.push("--ssl");
    if (ssl.rejectUnauthorized) {
      args.push("--ssl-verify-server-cert");
    } else {
      args.push("--skip-ssl-verify-server-cert");
    }
  } else {
    if (!ssl.rejectUnauthorized) {
      args.push("--ssl-mode=REQUIRED");
    } else if (ssl.verifyIdentity) {
      args.push("--ssl-mode=VERIFY_IDENTITY");
    } else {
      args.push("--ssl-mode=VERIFY_CA");
    }
  }
  if (ssl.ca) {
    args.push(`--ssl-ca=${ssl.ca}`);
  }
  if (ssl.cert) {
    args.push(`--ssl-cert=${ssl.cert}`);
  }
  if (ssl.key) {
    args.push(`--ssl-key=${ssl.key}`);
  }
}

export function buildMysqlDumpEnv(config: DbBackupConfig, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of MYSQL_CONNECTION_ENV_KEYS) {
    delete env[key];
  }
  if (config.password !== undefined && config.password !== null) {
    env.MYSQL_PWD = String(config.password);
  }
  return env;
}

export function buildPgDumpArgs(opts: { config: DbBackupConfig; outputPath: string }): string[] {
  const { config, outputPath } = opts;
  const args = ["--no-password", "--format=plain", "--no-owner", "--no-privileges", `--file=${outputPath}`];
  if (config.host) {
    args.push(`--host=${config.host}`);
  }
  if (config.port) {
    args.push(`--port=${config.port}`);
  }
  if (config.username) {
    args.push(`--username=${config.username}`);
  }
  args.push(`--dbname=${config.database}`);
  return args;
}

export function buildPgDumpEnv(opts: { config: DbBackupConfig; ssl: NormalizedSslConfig; baseEnv?: NodeJS.ProcessEnv }): NodeJS.ProcessEnv {
  const { config, ssl } = opts;
  const env: NodeJS.ProcessEnv = { ...(opts.baseEnv || process.env) };
  if (config.password !== undefined && config.password !== null) {
    env.PGPASSWORD = String(config.password);
  }
  env.PGCONNECT_TIMEOUT = "15";
  if (config.ssl !== undefined) {
    delete env.PGSSLMODE;
    delete env.PGSSLROOTCERT;
    delete env.PGSSLCERT;
    delete env.PGSSLKEY;
    if (!ssl.enabled) {
      env.PGSSLMODE = "disable";
    } else if (!ssl.rejectUnauthorized) {
      env.PGSSLMODE = "require";
    } else {
      env.PGSSLMODE = "verify-full";
    }
    if (ssl.ca) {
      env.PGSSLROOTCERT = ssl.ca;
    }
    if (ssl.cert) {
      env.PGSSLCERT = ssl.cert;
    }
    if (ssl.key) {
      env.PGSSLKEY = ssl.key;
    }
  }
  return env;
}

async function resolveSslConfig(rawSsl: unknown, tempDir: string): Promise<NormalizedSslConfig> {
  if (rawSsl === undefined || rawSsl === null || rawSsl === "" || isFalseValue(rawSsl)) {
    return { enabled: false, rejectUnauthorized: false, verifyIdentity: false };
  }
  if (rawSsl === "no-verify") {
    return { enabled: true, rejectUnauthorized: false, verifyIdentity: false };
  }
  if (isTrueValue(rawSsl)) {
    return { enabled: true, rejectUnauthorized: true, verifyIdentity: false };
  }
  if (typeof rawSsl !== "object") {
    return { enabled: true, rejectUnauthorized: true, verifyIdentity: false };
  }

  const sslObject = rawSsl as Record<string, any>;
  const rejectUnauthorized = !isFalseValue(sslObject.rejectUnauthorized);
  const verifyIdentity = isTrueValue(sslObject.verifyIdentity);
  const ca = await materializeSslFile(sslObject.ca, tempDir, "ssl-ca.pem");
  const cert = await materializeSslFile(sslObject.cert, tempDir, "ssl-cert.pem");
  const key = await materializeSslFile(sslObject.key, tempDir, "ssl-key.pem");
  return {
    enabled: true,
    rejectUnauthorized,
    verifyIdentity,
    ca,
    cert,
    key,
  };
}

async function materializeSslFile(value: unknown, tempDir: string, filename: string): Promise<string | undefined> {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  let text: string;
  if (Array.isArray(value)) {
    text = value.map(item => String(item)).join("\n");
  } else if (Buffer.isBuffer(value)) {
    text = value.toString("utf8");
  } else {
    text = String(value);
  }
  if (text.trim() === "") {
    return undefined;
  }
  if (text.includes("-----BEGIN")) {
    const filePath = path.join(tempDir, filename);
    await fs.promises.writeFile(filePath, text, { mode: 0o600 });
    return filePath;
  }
  if (!fs.existsSync(text)) {
    throw new Error(`数据库SSL配置文件不存在：${text}`);
  }
  return text;
}

type ProcessResult = {
  stdout: string;
  stderr: string;
};

async function runProcess(opts: {
  cmd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  logger: ILogger;
  captureStdout?: boolean;
}): Promise<ProcessResult> {
  const { cmd, args, env, logger, captureStdout } = opts;
  logger.info(`执行数据库备份命令：${cmd}`);
  return await new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const maxOutputLength = 16 * 1024;
    const append = (current: string, chunk: Buffer) => {
      if (current.length >= maxOutputLength) {
        return current;
      }
      return (current + chunk.toString()).slice(0, maxOutputLength);
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (captureStdout) {
        stdout = append(stdout, chunk);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });
    child.on("error", error => {
      reject(error);
    });
    child.on("close", code => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const detail = stderr.trim();
      const message = detail ? `${cmd} 执行失败：${detail}` : `${cmd} 执行失败，退出码 ${code}`;
      reject(new Error(message));
    });
  });
}

function isCommandNotFound(error: unknown) {
  return (error as any)?.code === "ENOENT";
}
