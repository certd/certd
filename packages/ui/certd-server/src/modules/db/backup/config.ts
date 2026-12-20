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
  logger: import("@certd/basic").ILogger;
  timeoutMs?: number;
  signal?: AbortSignal;
  allowMysqlEngineCheckFailure?: boolean;
  pgDumpPath?: string;
};

export function getDbBackupFileKind(type: DbBackupType) {
  if (type === "sqlite") {
    return "SQLite";
  }
  if (type === "mysql") {
    return "MySQL";
  }
  if (type === "mariadb") {
    return "MariaDB";
  }
  return "PostgreSQL";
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
