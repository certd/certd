import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { ILogger } from "@certd/basic";
import type { DbBackupConfig, DbBackupType } from "./config.js";
import { decryptBackupArchive } from "./encryption.js";
import { writeMysqlCredentialsFile, writePgCredentialsFile } from "./credentials.js";
import { buildMysqlRestoreArgs, detectMysqlClientFlavor, type MysqlClientFlavor } from "./mysql.js";
import { buildPgDumpEnv, buildPgRestoreArgs, resolvePsqlExecutable } from "./postgres.js";
import { buildIsolatedEnv, isCommandNotFound, runProcess } from "./process-runner.js";
import { resolveLocalBackupDir } from "./runner.js";
import { resolveSslConfig } from "./ssl.js";
import { withTempDir } from "./temp.js";
import { extractBackupZipEntryToFile, verifyBackupZip } from "./zip-verify.js";
import type { BackupManifest } from "./archive.js";

const KEY_ARCHIVE_MAGIC = Buffer.from("CDBKKEY1", "ascii");
const SQLITE_FILE_MAGIC = Buffer.from("SQLite format 3\u0000", "ascii");

export type BackupArchiveEncryption = "plain" | "password" | "key";

export type BackupArchiveAccess = {
  zipPath: string;
  password?: string;
  encryption: BackupArchiveEncryption;
  manifest: BackupManifest;
};

export type BackupArchiveNeedCredential = {
  needCredential: true;
  encryption: "password" | "key";
};

export type BackupPreviewResult = {
  needCredential?: false;
  encryption: BackupArchiveEncryption;
  manifest: BackupManifest;
  databaseFile: string | null;
};

export type OpenBackupArchiveOptions = {
  filePath: string;
  tempDir: string;
  password?: string;
  privateKey?: string;
  privateKeyPassphrase?: string;
  logger: ILogger;
  signal?: AbortSignal;
};

export async function resolveBackupFile(backupDir: string | undefined, filename: string) {
  const dir = resolveLocalBackupDir(backupDir);
  const name = String(filename || "").trim();
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\") || path.basename(name) !== name) {
    throw new Error("备份文件名不合法");
  }
  const filePath = path.resolve(dir, name);
  if (path.dirname(filePath) !== dir) {
    throw new Error("备份文件路径不合法");
  }
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(filePath);
  } catch (e: any) {
    if (e?.code === "ENOENT") {
      throw new Error("备份文件不存在");
    }
    throw e;
  }
  if (!stat.isFile()) {
    throw new Error("备份文件不存在或不是普通文件");
  }
  return { dir, filename: name, filePath };
}

async function isKeyEncryptedArchive(filePath: string) {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(KEY_ARCHIVE_MAGIC.length);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead < buffer.length) {
      return false;
    }
    return buffer.equals(KEY_ARCHIVE_MAGIC);
  } finally {
    await handle.close();
  }
}

function isNeedZipPasswordError(error: unknown) {
  const message = String((error as Error)?.message || error || "");
  return message.includes("请提供ZIP密码") || message.includes("使用了不支持的加密格式");
}

async function verifyZipWithOptionalPassword(zipPath: string, password: string | undefined) {
  try {
    const manifest = await verifyBackupZip(zipPath);
    return { needPassword: false as const, encrypted: false, manifest };
  } catch (e) {
    if (!isNeedZipPasswordError(e)) {
      throw e;
    }
    if (!password) {
      return { needPassword: true as const, encrypted: true, manifest: null };
    }
    const manifest = await verifyBackupZip(zipPath, { password });
    return { needPassword: false as const, encrypted: true, manifest };
  }
}

/**
 * 依据文件内容（而非文件名）识别加密方式并读取备份包：
 * - 文件头为 CDBKKEY1：RSA公钥加密文件；
 * - ZIP中央目录条目使用AES加密：ZIP密码加密；
 * - 其余按普通ZIP校验。
 */
export async function openBackupArchive(opts: OpenBackupArchiveOptions): Promise<BackupArchiveAccess | BackupArchiveNeedCredential> {
  const keyEncrypted = await isKeyEncryptedArchive(opts.filePath);
  if (keyEncrypted) {
    if (!opts.privateKey || !opts.privateKey.trim()) {
      return { needCredential: true, encryption: "key" };
    }
    const zipPath = path.join(opts.tempDir, "decrypted_backup.zip");
    await decryptBackupArchive({
      inputPath: opts.filePath,
      outputPath: zipPath,
      privateKey: opts.privateKey,
      privateKeyPassphrase: opts.privateKeyPassphrase,
      signal: opts.signal,
    });
    const zipResult = await verifyZipWithOptionalPassword(zipPath, opts.password);
    if (zipResult.needPassword) {
      return { needCredential: true, encryption: "password" };
    }
    return {
      zipPath,
      password: opts.password,
      encryption: "key",
      manifest: zipResult.manifest,
    };
  }

  const zipResult = await verifyZipWithOptionalPassword(opts.filePath, opts.password);
  if (zipResult.needPassword) {
    return { needCredential: true, encryption: "password" };
  }
  return {
    zipPath: opts.filePath,
    password: opts.password,
    encryption: zipResult.encrypted ? "password" : "plain",
    manifest: zipResult.manifest,
  };
}

function isMysqlGroup(type: string) {
  return type === "mysql" || type === "mariadb";
}

export function isCompatibleDatabaseType(backupType: DbBackupType, currentType: DbBackupType) {
  if (backupType === currentType) {
    return true;
  }
  return isMysqlGroup(backupType) && isMysqlGroup(currentType);
}

export function resolveDatabaseDumpFilename(manifest: BackupManifest, currentType: DbBackupType) {
  const files = (manifest.files || []).filter(file => file.name !== "manifest.json" && !file.name.startsWith("upload/"));
  const expectedExt = currentType === "sqlite" ? ".sqlite" : ".sql";
  const matched = files.find(file => file.name.toLowerCase().endsWith(expectedExt));
  if (matched) {
    return matched.name;
  }
  if (files.length === 1) {
    return files[0].name;
  }
  return null;
}

export async function previewBackupArchive(opts: {
  filePath: string;
  password?: string;
  privateKey?: string;
  privateKeyPassphrase?: string;
  currentDbType: DbBackupType;
  logger: ILogger;
  signal?: AbortSignal;
}): Promise<BackupPreviewResult | BackupArchiveNeedCredential> {
  return await withTempDir("certd_db_preview_", async tempDir => {
    const opened = await openBackupArchive({
      filePath: opts.filePath,
      tempDir,
      password: opts.password,
      privateKey: opts.privateKey,
      privateKeyPassphrase: opts.privateKeyPassphrase,
      logger: opts.logger,
      signal: opts.signal,
    });
    if ("needCredential" in opened) {
      return opened;
    }
    return {
      needCredential: false,
      encryption: opened.encryption,
      manifest: opened.manifest,
      databaseFile: resolveDatabaseDumpFilename(opened.manifest, opts.currentDbType),
    };
  });
}

async function restoreSqliteDatabase(dumpPath: string, config: DbBackupConfig, logger: ILogger) {
  const targetPath = config.database;
  if (!targetPath || targetPath === ":memory:") {
    throw new Error("SQLite数据库路径未配置或为内存数据库，无法恢复");
  }
  const headerHandle = await fs.promises.open(dumpPath, "r");
  try {
    const header = Buffer.alloc(SQLITE_FILE_MAGIC.length);
    const { bytesRead } = await headerHandle.read(header, 0, header.length, 0);
    if (bytesRead < header.length || !header.equals(SQLITE_FILE_MAGIC)) {
      throw new Error("SQLite备份文件格式无效");
    }
  } finally {
    await headerHandle.close();
  }
  let restored = false;
  try {
    const module = (await import("better-sqlite3")) as unknown as { default?: any };
    if (module.default) {
      const db = new module.default(dumpPath, { readonly: true, fileMustExist: true, timeout: 5000 });
      try {
        await db.backup(targetPath);
        restored = true;
      } finally {
        try {
          db.close();
        } catch (e) {
          // ignore close failure
        }
      }
    }
  } catch (e: any) {
    const message = String(e?.message || e);
    const nativeUnavailable =
      e?.code === "ERR_DLOPEN_FAILED" ||
      e?.code === "MODULE_NOT_FOUND" ||
      message.includes("Could not locate the bindings file") ||
      message.includes("Cannot find module 'better-sqlite3'");
    if (!nativeUnavailable) {
      throw e;
    }
    logger.warn("better-sqlite3不可用，尝试使用sqlite3命令行恢复数据库");
  }
  if (!restored) {
    const escapedDumpPath = dumpPath.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    try {
      await runProcess({
        cmd: "sqlite3",
        args: [targetPath, `.restore "${escapedDumpPath}"`],
        env: buildIsolatedEnv(),
        logger,
      });
    } catch (e) {
      if (isCommandNotFound(e)) {
        throw new Error("SQLite恢复不可用：better-sqlite3加载失败且未找到sqlite3命令");
      }
      throw e;
    }
  }
}

async function restoreMysqlDatabase(opts: {
  dumpPath: string;
  config: DbBackupConfig;
  tempDir: string;
  logger: ILogger;
  signal?: AbortSignal;
}) {
  const { dumpPath, config, tempDir, logger, signal } = opts;
  const candidates = config.type === "mariadb" ? ["mariadb", "mysql"] : ["mysql", "mariadb"];
  const ssl = await resolveSslConfig(config.ssl, tempDir);
  await withTempDir("certd_db_restore_cred_", async credentialsDir => {
    const credentialsFile = await writeMysqlCredentialsFile(credentialsDir, config.password);
    const env = buildIsolatedEnv();
    for (const cmd of candidates) {
      let flavor: MysqlClientFlavor;
      try {
        flavor = await detectMysqlClientFlavor(cmd, credentialsFile, env, {
          config,
          logger,
          signal,
        });
      } catch (e) {
        if (isCommandNotFound(e)) {
          continue;
        }
        throw e;
      }
      const args = buildMysqlRestoreArgs({ config, credentialsFile, flavor, ssl });
      await runProcess({
        cmd,
        args,
        env,
        logger,
        stdinPath: dumpPath,
        timeoutMs: 30 * 60 * 1000,
        signal,
        secrets: config.password ? [config.password] : [],
      });
      return;
    }
    throw new Error(`未找到可用的 MySQL 恢复命令（${candidates.join(" / ")}）`);
  });
}

async function restorePostgresDatabase(opts: {
  dumpPath: string;
  config: DbBackupConfig;
  tempDir: string;
  pgDumpPath?: string;
  logger: ILogger;
  signal?: AbortSignal;
}) {
  const { dumpPath, config, tempDir, logger, signal } = opts;
  const ssl = await resolveSslConfig(config.ssl, tempDir);
  const cmd = await resolvePsqlExecutable(opts.pgDumpPath);
  // 兼容旧版不含DROP语句的pg_dump输出：在同一事务中先重建public schema，失败时整体回滚
  const restoreSqlPath = path.join(tempDir, "pg_restore_with_schema_reset.sql");
  await fs.promises.writeFile(restoreSqlPath, "DROP SCHEMA IF EXISTS public CASCADE;\nCREATE SCHEMA public;\n", { mode: 0o600 });
  await pipeline(fs.createReadStream(dumpPath), fs.createWriteStream(restoreSqlPath, { flags: "a", mode: 0o600 }));
  await withTempDir("certd_db_restore_cred_", async credentialsDir => {
    const credentialsFile = await writePgCredentialsFile(credentialsDir, config);
    const env = buildPgDumpEnv({ config, ssl, credentialsFile });
    const args = buildPgRestoreArgs({ config, dumpPath: restoreSqlPath });
    try {
      await runProcess({
        cmd,
        args,
        env,
        logger,
        timeoutMs: 30 * 60 * 1000,
        signal,
        secrets: config.password ? [config.password] : [],
      });
    } catch (e) {
      if (isCommandNotFound(e)) {
        throw new Error("未找到 psql 命令，请先安装 PostgreSQL 客户端后重试");
      }
      throw e;
    }
  });
}

export async function restoreDatabaseFromBackup(opts: {
  filePath: string;
  config: DbBackupConfig;
  password?: string;
  privateKey?: string;
  privateKeyPassphrase?: string;
  pgDumpPath?: string;
  logger: ILogger;
  signal?: AbortSignal;
}): Promise<{ manifest: BackupManifest; databaseFile: string; encryption: BackupArchiveEncryption }> {
  return await withTempDir("certd_db_restore_", async tempDir => {
    const opened = await openBackupArchive({
      filePath: opts.filePath,
      tempDir,
      password: opts.password,
      privateKey: opts.privateKey,
      privateKeyPassphrase: opts.privateKeyPassphrase,
      logger: opts.logger,
      signal: opts.signal,
    });
    if ("needCredential" in opened) {
      throw new Error(opened.encryption === "key" ? "备份文件需要RSA私钥解密" : "备份文件需要ZIP密码解密");
    }
    if (!isCompatibleDatabaseType(opened.manifest.database_type, opts.config.type)) {
      throw new Error(`备份数据库类型(${opened.manifest.database_type})与当前数据库类型(${opts.config.type})不一致，无法恢复`);
    }
    const databaseFile = resolveDatabaseDumpFilename(opened.manifest, opts.config.type);
    if (!databaseFile) {
      throw new Error("备份包中未找到数据库导出文件");
    }
    const manifestFile = opened.manifest.files.find(file => file.name === databaseFile);
    if (!manifestFile) {
      throw new Error("备份清单中缺少数据库导出文件信息");
    }
    const dumpPath = path.join(tempDir, `restore_${opened.manifest.database_type === "sqlite" ? "db.sqlite" : "dump.sql"}`);
    const extracted = await extractBackupZipEntryToFile(opened.zipPath, databaseFile, dumpPath, { password: opened.password });
    if (extracted.size !== manifestFile.size || extracted.sha256 !== manifestFile.sha256) {
      throw new Error("数据库导出文件校验失败，备份包可能已损坏或被篡改");
    }
    if (opts.config.type === "sqlite") {
      await restoreSqliteDatabase(dumpPath, opts.config, opts.logger);
    } else if (opts.config.type === "mysql" || opts.config.type === "mariadb") {
      await restoreMysqlDatabase({ dumpPath, config: opts.config, tempDir, logger: opts.logger, signal: opts.signal });
    } else if (opts.config.type === "postgres") {
      await restorePostgresDatabase({
        dumpPath,
        config: opts.config,
        tempDir,
        pgDumpPath: opts.pgDumpPath,
        logger: opts.logger,
        signal: opts.signal,
      });
    } else {
      throw new Error(`不支持的数据库类型：${(opts.config as any).type}`);
    }
    return {
      manifest: opened.manifest,
      databaseFile,
      encryption: opened.encryption,
    };
  });
}
