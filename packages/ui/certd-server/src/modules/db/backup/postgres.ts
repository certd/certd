import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { DbBackupConfig, DbBackupDumpOptions } from "./config.js";
import { writePgCredentialsFile } from "./credentials.js";
import { buildIsolatedEnv, isCommandNotFound, runProcess } from "./process-runner.js";
import { resolveSslConfig, type NormalizedSslConfig } from "./ssl.js";
import { withTempDir } from "./temp.js";

export async function resolvePgDumpExecutable(configuredPath?: string): Promise<string> {
  const customPath = String(configuredPath || "").trim();
  if (customPath) {
    if (!path.isAbsolute(customPath)) {
      throw new Error(`配置的pg_dump路径必须为绝对路径：${customPath}`);
    }
    let realPath: string;
    try {
      realPath = await fs.promises.realpath(customPath);
    } catch (e) {
      throw new Error(`配置的pg_dump路径不存在或不可执行：${customPath}`);
    }
    const stat = await fs.promises.lstat(realPath);
    if (!stat.isFile()) {
      throw new Error(`配置的pg_dump路径不是普通文件：${customPath}`);
    }
    try {
      await fs.promises.access(realPath, fs.constants.X_OK);
    } catch (e) {
      throw new Error(`配置的pg_dump路径不存在或不可执行：${customPath}`);
    }
    if (process.platform !== "win32") {
      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      if (uid !== undefined && stat.uid !== 0 && stat.uid !== uid) {
        throw new Error(`配置的pg_dump文件所有者不可信：${customPath}`);
      }
      if ((stat.mode & 0o022) !== 0) {
        throw new Error(`配置的pg_dump文件权限过宽（禁止组/其他用户写入）：${customPath}`);
      }
    }
    return realPath;
  }
  const searchRoot = "/usr/lib/postgresql";
  try {
    const entries = await fs.promises.readdir(searchRoot, { withFileTypes: true });
    const versions = entries
      .filter(entry => entry.isDirectory() && /^\d+$/.test(entry.name))
      .map(entry => entry.name)
      .sort((a, b) => Number(b) - Number(a));
    for (const version of versions) {
      const candidate = path.join(searchRoot, version, "bin", "pg_dump");
      try {
        await fs.promises.access(candidate, fs.constants.X_OK);
        return candidate;
      } catch (e) {
        // 继续尝试下一个版本
      }
    }
  } catch (e) {
    // 非 Debian 多版本目录结构时回退到 PATH 中的 pg_dump
  }
  return "pg_dump";
}

export async function detectPgDumpAvailable(): Promise<boolean> {
  try {
    const cmd = await resolvePgDumpExecutable();
    await runProcess({
      cmd,
      args: ["--version"],
      env: buildIsolatedEnv(),
      logger: { info() {}, warn() {}, error() {} } as any,
      captureStdout: true,
      timeoutMs: 5000,
    });
    return true;
  } catch (e) {
    return false;
  }
}

export async function resolvePsqlExecutable(pgDumpPath?: string) {
  try {
    const pgDump = await resolvePgDumpExecutable(pgDumpPath);
    if (path.isAbsolute(pgDump)) {
      const psqlPath = path.join(path.dirname(pgDump), "psql");
      try {
        await fs.promises.access(psqlPath, fs.constants.X_OK);
        return psqlPath;
      } catch (e) {
        // 回退到 PATH 中的 psql
      }
    }
  } catch (e) {
    // pg_dump 路径配置无效时仍尝试 PATH 中的 psql
  }
  return "psql";
}

export function buildPgRestoreArgs(opts: { config: DbBackupConfig; dumpPath: string }): string[] {
  const { config, dumpPath } = opts;
  const args = ["--no-password", "-v", "ON_ERROR_STOP=1", "--single-transaction"];
  if (config.host) {
    args.push(`--host=${config.host}`);
  }
  if (config.port) {
    args.push(`--port=${config.port}`);
  }
  if (config.username) {
    args.push(`--username=${config.username}`);
  }
  args.push(`--dbname=${config.database}`, `--file=${dumpPath}`);
  return args;
}

export function buildPgDumpArgs(opts: { config: DbBackupConfig; outputPath: string }): string[] {
  const { config, outputPath } = opts;
  const args = ["--no-password", "--format=plain", "--clean", "--if-exists", "--no-owner", "--no-privileges", `--file=${outputPath}`];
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

export function buildPgDumpEnv(opts: {
  config: DbBackupConfig;
  ssl: NormalizedSslConfig;
  credentialsFile: string;
  baseEnv?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const { ssl, credentialsFile } = opts;
  const overrides: Record<string, string> = {
    PGPASSFILE: credentialsFile,
    PGCONNECT_TIMEOUT: "15",
  };
  if (!ssl.enabled) {
    overrides.PGSSLMODE = "disable";
  } else if (!ssl.rejectUnauthorized) {
    overrides.PGSSLMODE = "require";
  } else {
    overrides.PGSSLMODE = "verify-full";
  }
  if (ssl.enabled) {
    if (ssl.ca) {
      overrides.PGSSLROOTCERT = ssl.ca;
    }
    if (ssl.cert) {
      overrides.PGSSLCERT = ssl.cert;
    }
    if (ssl.key) {
      overrides.PGSSLKEY = ssl.key;
    }
  }
  return buildIsolatedEnv(overrides, opts.baseEnv);
}

async function readPgDumpServerMajor(outputPath: string) {
  const handle = await fs.promises.open(outputPath, "r");
  try {
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, bytesRead).toString("utf8");
    const match = head.match(/^-- Dumped from database version (\d+)/m);
    return match ? Number(match[1]) : 0;
  } finally {
    await handle.close();
  }
}

/**
 * pg_dump 17/18 会无条件输出 SET transaction_timeout = 0，但 PostgreSQL 14-16 不识别该参数，
 * 导致导出的SQL无法恢复到旧版本服务器。按dump头部的服务器版本在需要时以流式方式移除该行。
 */
export async function rewritePgDumpForRestore(outputPath: string, tempDir: string) {
  const serverMajor = await readPgDumpServerMajor(outputPath);
  if (!(serverMajor > 0 && serverMajor < 17)) {
    return false;
  }
  const tmpPath = path.join(tempDir, `.pg_dump_sanitize_${process.pid}_${crypto.randomBytes(4).toString("hex")}.sql`);
  const source = fs.createReadStream(outputPath, { encoding: "utf8" });
  const target = fs.createWriteStream(tmpPath, { mode: 0o600 });
  let pending = "";
  let removed = false;
  const shouldSkipLine = (line: string) => {
    if (removed) {
      return false;
    }
    if (line === "SET transaction_timeout = 0;\n" || line === "SET transaction_timeout = 0;\r\n") {
      removed = true;
      return true;
    }
    return false;
  };
  try {
    for await (const chunk of source) {
      pending += chunk;
      let lineEnd = pending.indexOf("\n");
      while (lineEnd >= 0) {
        const line = pending.slice(0, lineEnd + 1);
        pending = pending.slice(lineEnd + 1);
        if (!shouldSkipLine(line)) {
          if (!target.write(line)) {
            await once(target, "drain");
          }
        }
        lineEnd = pending.indexOf("\n");
      }
    }
    if (pending && !shouldSkipLine(pending)) {
      target.write(pending);
    }
    target.end();
    await once(target, "finish");
    await fs.promises.rename(tmpPath, outputPath);
    return removed;
  } catch (e) {
    source.destroy();
    target.destroy();
    await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
    throw e;
  }
}

export async function dumpPostgres(opts: DbBackupDumpOptions) {
  const { config, outputPath, tempDir, logger } = opts;
  const ssl = await resolveSslConfig(config.ssl, tempDir);
  await withTempDir("certd_db_cred_", async credentialsDir => {
    const credentialsFile = await writePgCredentialsFile(credentialsDir, config);
    const args = buildPgDumpArgs({ config, outputPath });
    const env = buildPgDumpEnv({ config, ssl, credentialsFile });
    const cmd = await resolvePgDumpExecutable(opts.pgDumpPath);
    try {
      await runProcess({
        cmd,
        args,
        env,
        logger,
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
        secrets: config.password ? [config.password] : [],
      });
      if (await rewritePgDumpForRestore(outputPath, tempDir)) {
        logger.info(`[db-backup] 已移除pg_dump输出中旧版本PostgreSQL不支持的SET transaction_timeout，确保备份可恢复`);
      }
    } catch (e) {
      if (isCommandNotFound(e)) {
        throw new Error("未找到 pg_dump 命令，请先安装 PostgreSQL 客户端后重试");
      }
      const message = String((e as Error)?.message || "");
      if (/server version:[\s\S]*pg_dump version:|server version .*newer than pg_dump/i.test(message)) {
        throw new Error("PostgreSQL服务器版本高于当前pg_dump客户端版本，请安装匹配版本的PostgreSQL客户端（例如postgresql-client-18）");
      }
      throw e;
    }
  });
}
