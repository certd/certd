import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { createRequire } from "node:module";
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

function escapeMysqlOptionValue(value: string) {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("\"", "\\\"")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t");
}

export async function writeMysqlCredentialsFile(dir: string, password: string | undefined): Promise<string> {
  const filePath = path.join(dir, "client.cnf");
  let content = "[client]\n";
  if (password !== undefined && password !== null) {
    content += `password="${escapeMysqlOptionValue(String(password))}"\n`;
  }
  await fs.promises.writeFile(filePath, content, { mode: 0o600 });
  await fs.promises.chmod(filePath, 0o600);
  return filePath;
}

function escapePgpassField(value: string, fieldName: string) {
  if (value.includes("\n") || value.includes("\r")) {
    throw new Error(`数据库凭据字段包含不支持的换行符：${fieldName}`);
  }
  return value.replaceAll("\\", "\\\\").replaceAll(":", "\\:");
}

export async function writePgCredentialsFile(dir: string, config: DbBackupConfig): Promise<string> {
  const filePath = path.join(dir, ".pgpass");
  let content = "";
  if (config.password !== undefined && config.password !== null) {
    const host = config.host || "localhost";
    const port = String(config.port || 5432);
    const database = config.database;
    const username = config.username || os.userInfo().username;
    const fields = [host, port, database, username, String(config.password)].map((value, index) =>
      escapePgpassField(value, ["host", "port", "database", "username", "password"][index])
    );
    content = `${fields.join(":")}\n`;
  }
  await fs.promises.writeFile(filePath, content, { mode: 0o600 });
  await fs.promises.chmod(filePath, 0o600);
  return filePath;
}

export type NormalizedSslConfig = {
  enabled: boolean;
  rejectUnauthorized: boolean;
  verifyIdentity: boolean;
  ca?: string;
  cert?: string;
  key?: string;
};

function isFalseValue(value: unknown) {
  return value === false || value === "false";
}

function isTrueValue(value: unknown) {
  return value === true || value === "true";
}

export async function resolveSslConfig(rawSsl: unknown, tempDir: string): Promise<NormalizedSslConfig> {
  if (rawSsl === undefined || rawSsl === null || rawSsl === "" || isFalseValue(rawSsl)) {
    return { enabled: false, rejectUnauthorized: false, verifyIdentity: false };
  }
  if (rawSsl === "no-verify") {
    return { enabled: true, rejectUnauthorized: false, verifyIdentity: false };
  }
  if (isTrueValue(rawSsl)) {
    return { enabled: true, rejectUnauthorized: true, verifyIdentity: true };
  }
  if (typeof rawSsl !== "object") {
    return { enabled: true, rejectUnauthorized: true, verifyIdentity: true };
  }

  const sslObject = rawSsl as Record<string, any>;
  const rejectUnauthorized = !isFalseValue(sslObject.rejectUnauthorized);
  // 默认校验服务器主机名（MySQL使用VERIFY_IDENTITY），仅显式 verifyIdentity=false 时降级为仅校验CA
  const verifyIdentity = !isFalseValue(sslObject.verifyIdentity);
  const ca = await materializeSslFile(sslObject.ca, tempDir, "ssl-ca.pem", false);
  const cert = await materializeSslFile(sslObject.cert, tempDir, "ssl-cert.pem", false);
  const key = await materializeSslFile(sslObject.key, tempDir, "ssl-key.pem", true);
  return {
    enabled: true,
    rejectUnauthorized,
    verifyIdentity,
    ca,
    cert,
    key,
  };
}

async function materializeSslFile(value: unknown, tempDir: string, filename: string, privateKey: boolean): Promise<string | undefined> {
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
    await fs.promises.chmod(filePath, 0o600);
    return filePath;
  }
  let realPath: string;
  try {
    realPath = await fs.promises.realpath(text);
  } catch (e) {
    throw new Error(`数据库SSL配置文件不存在：${text}`);
  }
  const stat = await fs.promises.stat(realPath);
  if (!stat.isFile()) {
    throw new Error(`数据库SSL配置不是普通文件：${text}`);
  }
  try {
    await fs.promises.access(realPath, fs.constants.R_OK);
  } catch (e) {
    throw new Error(`数据库SSL配置文件不可读：${text}`);
  }
  if (privateKey && process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new Error(`数据库SSL私钥文件权限过宽，请设置为仅当前用户可读（例如0600）：${text}`);
  }
  return realPath;
}

export async function withTempDir<T>(prefix: string, callback: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    await fs.promises.chmod(dir, 0o700);
    return await callback(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

export async function hashFile(filePath: string): Promise<{ size: number; sha256: string }> {
  return await new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    let size = 0;
    const stream = fs.createReadStream(filePath);
    stream.on("data", chunk => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      hash.update(buffer);
    });
    stream.on("error", reject);
    stream.on("end", () => {
      resolve({ size, sha256: hash.digest("hex") });
    });
  });
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function validateSegment(segment: string, name: string) {
  if (!segment || segment === "." || segment === "..") {
    throw new Error(`不安全的ZIP条目路径：${name}`);
  }
  if (/[\x00-\x1f\x7f]/.test(segment)) {
    throw new Error(`不安全的ZIP条目路径：包含控制字符（${name}）`);
  }
  if (segment.includes(":")) {
    throw new Error(`不安全的ZIP条目路径：包含冒号（${name}）`);
  }
  if (/[. ]$/.test(segment)) {
    throw new Error(`不安全的ZIP条目路径：末尾不能为点或空格（${name}）`);
  }
  if (WINDOWS_RESERVED_NAME.test(segment)) {
    throw new Error(`不安全的ZIP条目路径：包含Windows保留名称（${name}）`);
  }
}

export function normalizeZipEntryName(name: string, opts: { allowDirectory?: boolean } = {}): string {
  if (typeof name !== "string" || name.length === 0) {
    throw new Error("ZIP条目名称不能为空");
  }
  if (name.includes("\0")) {
    throw new Error(`不安全的ZIP条目路径：包含NUL字符（${name}）`);
  }
  if (name.includes("\\")) {
    throw new Error(`不安全的ZIP条目路径：包含反斜杠（${name}）`);
  }
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) {
    throw new Error(`不安全的ZIP条目路径：不允许绝对路径或盘符路径（${name}）`);
  }
  let isDirectory = false;
  let normalizedInput = name;
  if (opts.allowDirectory && name.endsWith("/")) {
    isDirectory = true;
    normalizedInput = name.slice(0, -1);
  }
  if (!normalizedInput) {
    throw new Error(`不安全的ZIP条目路径：${name}`);
  }
  const segments = normalizedInput.split("/").map(segment => segment.normalize("NFC"));
  for (const segment of segments) {
    validateSegment(segment, name);
  }
  const normalized = segments.join("/");
  if (normalized !== name && !(isDirectory && `${normalized}/` === name)) {
    throw new Error(`ZIP条目路径未规范化：${name}`);
  }
  return isDirectory ? `${normalized}/` : normalized;
}

const require = createRequire(import.meta.url);
let cachedCertdVersion: string | undefined;

export function getCertdVersion() {
  if (cachedCertdVersion !== undefined) {
    return cachedCertdVersion;
  }
  try {
    cachedCertdVersion = String(require("../../../../package.json").version || "unknown");
  } catch (e) {
    cachedCertdVersion = "unknown";
  }
  return cachedCertdVersion;
}

export const DEFAULT_BACKUP_TIMEOUT_MS = 30 * 60 * 1000;

const SAFE_ENV_KEYS = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "ComSpec",
  "COMSPEC",
  "WINDIR",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "HOME",
  "USERPROFILE",
  "LD_LIBRARY_PATH",
  "DYLD_LIBRARY_PATH",
];

export function buildIsolatedEnv(
  overrides: Record<string, string | undefined> = {},
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_KEYS) {
    const value = baseEnv[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

type ProcessResult = {
  stdout: string;
  stderr: string;
};

export type RunProcessOptions = {
  cmd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  logger: ILogger;
  captureStdout?: boolean;
  stdinPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  secrets?: string[];
  killGraceMs?: number;
};

export async function runProcess(opts: RunProcessOptions): Promise<ProcessResult> {
  const { cmd, args, env, logger, captureStdout, stdinPath, timeoutMs, signal, secrets } = opts;
  const killGraceMs = opts.killGraceMs === undefined ? 3000 : opts.killGraceMs;
  logger.info(`执行数据库备份命令：${cmd}`);
  if (signal?.aborted) {
    throw new Error("数据库备份已取消");
  }
  return await new Promise((resolve, reject) => {
    const useProcessGroup = process.platform !== "win32";
    const child = spawn(cmd, args, {
      env,
      shell: false,
      windowsHide: true,
      detached: useProcessGroup,
      stdio: [stdinPath ? "pipe" : "ignore", "pipe", "pipe"],
    });
    let stdinStream: fs.ReadStream | undefined;
    const processGroupId = useProcessGroup ? child.pid : undefined;
    let stdout = "";
    let stderr = "";
    let settled = false;
    let finalizing = false;
    let abortError: Error | undefined;
    let abortTime = 0;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const maxOutputLength = 16 * 1024;
    const append = (current: string, chunk: Buffer) => {
      if (current.length >= maxOutputLength) {
        return current;
      }
      return (current + chunk.toString()).slice(0, maxOutputLength);
    };
    const sanitize = (text: string) => {
      let result = text;
      for (const secret of secrets || []) {
        if (secret) {
          result = result.split(secret).join("***");
        }
      }
      return result;
    };
    const clearTimers = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };
    const killProcessTree = (force: boolean) => {
      const pid = child.pid;
      if (!pid) {
        return;
      }
      if (process.platform === "win32") {
        const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          shell: false,
          windowsHide: true,
          stdio: "ignore",
        });
        killer.on("error", () => {
          try {
            child.kill();
          } catch (e) {
            // 进程可能已经退出
          }
        });
        return;
      }
      const signal = force ? "SIGKILL" : "SIGTERM";
      try {
        process.kill(-pid, signal);
      } catch (e) {
        try {
          child.kill(signal);
        } catch (innerError) {
          // 进程可能已经退出
        }
      }
    };
    const isProcessGroupAlive = () => {
      if (!processGroupId) {
        return false;
      }
      try {
        process.kill(-processGroupId, 0);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === "EPERM";
      }
    };
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const cleanupProcessGroup = async () => {
      if (process.platform === "win32" || !processGroupId) {
        return;
      }
      if (!isProcessGroupAlive()) {
        return;
      }
      try {
        process.kill(-processGroupId, "SIGTERM");
      } catch (e) {
        // 进程组可能已经退出
      }
      const deadline = (abortTime || Date.now()) + killGraceMs;
      while (isProcessGroupAlive()) {
        if (Date.now() >= deadline) {
          break;
        }
        await sleep(25);
      }
      if (isProcessGroupAlive()) {
        try {
          process.kill(-processGroupId, "SIGKILL");
        } catch (e) {
          // 进程组可能已经退出
        }
        const killDeadline = Date.now() + 2000;
        while (isProcessGroupAlive() && Date.now() < killDeadline) {
          await sleep(25);
        }
      }
      if (isProcessGroupAlive()) {
        logger.warn("数据库备份子进程组在终止后仍有残留进程");
      }
    };
    const onAbort = () => {
      abortProcess(new Error("数据库备份已取消"));
    };
    const abortProcess = (error: Error) => {
      if (abortError || settled) {
        return;
      }
      abortError = error;
      abortTime = Date.now();
      killProcessTree(false);
      killTimer = setTimeout(() => {
        if (!settled) {
          killProcessTree(true);
        }
      }, killGraceMs);
    };
    const finish = (error?: Error, result?: ProcessResult) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimers();
      if (stdinStream) {
        stdinStream.destroy();
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      if (error) {
        reject(error);
      } else {
        resolve(result as ProcessResult);
      }
    };
    const finalize = (callback: () => void) => {
      if (finalizing || settled) {
        return;
      }
      finalizing = true;
      cleanupProcessGroup()
        .catch(() => undefined)
        .finally(() => {
          callback();
        });
    };

    if (stdinPath) {
      stdinStream = fs.createReadStream(stdinPath);
      stdinStream.on("error", error => {
        abortProcess(new Error(`读取恢复数据文件失败：${error.message}`));
      });
      child.stdin?.on("error", () => {
        // 子进程提前退出时忽略 EPIPE，由 close 事件给出真实错误
      });
      stdinStream.pipe(child.stdin as NodeJS.WritableStream);
    }
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const effectiveTimeout = timeoutMs === undefined ? DEFAULT_BACKUP_TIMEOUT_MS : timeoutMs;
    if (effectiveTimeout > 0) {
      timeoutTimer = setTimeout(() => {
        abortProcess(new Error(`${cmd} 执行超时（${effectiveTimeout}ms）`));
      }, effectiveTimeout);
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (captureStdout) {
        stdout = append(stdout, chunk);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });
    child.on("error", error => {
      finalize(() => {
        if (abortError) {
          finish(abortError);
          return;
        }
        finish(error);
      });
    });
    child.on("close", code => {
      finalize(() => {
        if (abortError) {
          finish(abortError);
          return;
        }
        if (code === 0) {
          finish(undefined, { stdout, stderr });
          return;
        }
        const detail = sanitize(stderr.trim());
        const message = detail ? `${cmd} 执行失败：${detail}` : `${cmd} 执行失败，退出码 ${code}`;
        finish(new Error(message));
      });
    });
  });
}

export function isCommandNotFound(error: unknown) {
  return (error as any)?.code === "ENOENT";
}
