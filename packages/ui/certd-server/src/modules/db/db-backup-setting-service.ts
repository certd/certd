import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import parser from "cron-parser";
import { Config, Inject, Provide, Scope, ScopeEnum } from "@midwayjs/core";
import { cache, logger } from "@certd/basic";
import { BaseSettings, EncryptService, SysSettingsService } from "@certd/lib-server";
import { DbAdapter } from "./index.js";
import { Cron } from "../cron/cron.js";
import {
  DEFAULT_BACKUP_DIR,
  DEFAULT_FILE_PREFIX,
  DbBackupSigningService,
  assertBackupArchiveEntry,
  checkBackupInstanceIdentity,
  detectBackupEncryption,
  detectPgDumpAvailable,
  getSigningPublicKeyId,
  inferBackupSourceFromFilename,
  inspectBackupEnvelope,
  isBackupEnvelope,
  isStandardBackupFileName,
  listLocalBackupFiles,
  loadBackupPublicKey,
  normalizeBackupFilePrefix,
  normalizeRetainDays,
  readBackupArchiveManifest,
  readBackupZipManifest,
  resolveBackupZipLimits,
  restoreDatabaseFromBackup,
  runLocalDatabaseBackup,
  verifyBackupEnvelope,
  verifyBackupManifestSignature,
  withTempDir,
} from "./backup/index.js";
import type { BackupManifest } from "./backup/archive.js";
import type { BackupEnvelopeVerifyResult } from "./backup/signing-service.js";

export type DbBackupTaskStatus = "running" | "completed" | "failed";

export type DbBackupTaskInfo = {
  taskId: string;
  name: string;
  status: DbBackupTaskStatus;
  mtime: string;
  size: number;
  filename?: string;
  encryption?: "none" | "password" | "key";
  error?: string;
};

const manualBackupTasks = new Map<string, DbBackupTaskInfo & { dir: string }>();
const MAX_RETAINED_BACKUP_TASKS = 50;

function pruneManualBackupTasks() {
  const completedTasks = Array.from(manualBackupTasks.values())
    .filter(task => task.status !== "running")
    .sort((left, right) => Date.parse(left.mtime) - Date.parse(right.mtime));
  while (completedTasks.length > MAX_RETAINED_BACKUP_TASKS) {
    const task = completedTasks.shift();
    if (task) {
      manualBackupTasks.delete(task.taskId);
    }
  }
}

export class DbBackupSetting extends BaseSettings {
  static __key__ = "sys.db.backup";
  static __title__ = "数据库备份设置";
  backupDir = DEFAULT_BACKUP_DIR;
  backupFilePrefix = DEFAULT_FILE_PREFIX;
  backupWithUpload = true;
  backupKey = "";
  backupPasswordEncrypted = "";
  backupPgDumpPath = "";
  scheduleCron = "";
  scheduleRetainDays = 0;
  scheduleMaxBackupCount = 0;
}

export type DbBackupRunRequest = {
  dir?: string;
  filePrefix?: string;
  withUpload?: boolean;
  backupPassword?: string;
  backupKey?: string;
  pgDumpPath?: string;
};

export type DbBackupPreviewRequest = {
  dir?: string;
  filename: string;
  password?: string;
  privateKey?: string;
  privateKeyPassphrase?: string;
};

export type DbBackupRestoreRequest = {
  dir?: string;
  filename: string;
  password?: string;
  privateKey?: string;
  privateKeyPassphrase?: string;
  pgDumpPath?: string;
  overwriteUploads?: boolean;
  acceptInstanceMismatchRisk?: boolean;
  acceptUnknownSignerRisk?: boolean;
};

export type DbBackupPreviewResult = {
  needCredential?: boolean;
  encryption?: "plain" | "password" | "key";
  manifest?: any;
  databaseFile?: string | null;
  filenameModified?: boolean;
  signature?: any;
  signatureSource?: "local" | "trusted" | "unknown";
  instanceCheck?: any;
  format?: "legacy" | "envelope";
  envelope?: DbBackupEnvelopeSummary;
};

export type DbBackupEnvelopeSummary = {
  formatVersion: number;
  instanceId: string;
  encryptionMode: "none" | "password" | "key";
  createdAt: string;
  keyId: string;
  publicKeyPem: string;
  signerTrust: "local" | "trusted" | "unknown";
  signatureVerified: boolean;
  payloadVerified: boolean;
  innerManifestVerified: boolean;
};

export type DbBackupScheduleRequest = {
  backupDir?: string;
  encryption?: "none" | "password" | "key";
  cron?: string;
  filePrefix?: string;
  withUpload?: boolean;
  backupPassword?: string;
  clearBackupPassword?: boolean;
  backupKey?: string;
  pgDumpPath?: string;
  retainDays?: number;
  maxBackupCount?: number;
};

@Provide()
@Scope(ScopeEnum.Request, { allowDowngrade: true })
export class DbBackupSettingService {
  @Inject()
  dbAdapter: DbAdapter;

  @Inject()
  signingService: DbBackupSigningService;

  @Inject()
  sysSettingsService: SysSettingsService;

  @Inject()
  encryptService: EncryptService;

  @Inject()
  cron: Cron;

  @Config("staticFile")
  staticFileConfig: any;

  dataDir = path.resolve("data");

  getDbBackupConfig() {
    return this.dbAdapter.getBackupConfig();
  }

  private async ensureEncryptorReady() {
    if (!this.encryptService.encryptor) {
      await this.encryptService.doInit();
    }
  }

  async getDbBackupSetting(): Promise<DbBackupSetting> {
    if (!this.sysSettingsService) {
      return new DbBackupSetting();
    }
    return await this.sysSettingsService.getSetting<DbBackupSetting>(DbBackupSetting);
  }

  private async canonicalizeForCheck(target: string) {
    let current = path.resolve(target);
    const tail: string[] = [];
    while (true) {
      try {
        const real = await fs.promises.realpath(current);
        return path.join(real, ...tail.reverse());
      } catch (e: any) {
        if (e?.code !== "ENOENT") {
          throw e;
        }
        const parent = path.dirname(current);
        if (parent === current) {
          return path.resolve(target);
        }
        tail.push(path.basename(current));
        current = parent;
      }
    }
  }

  private async getForbiddenBackupRoots() {
    const roots = new Set<string>();
    roots.add(path.resolve(process.cwd(), "public"));
    roots.add(path.resolve(this.dataDir, "upload"));
    roots.add(path.resolve(process.cwd(), "data", "upload"));
    roots.add(path.resolve(process.cwd(), "data", "upload", "public"));
    const dirs = this.staticFileConfig?.dirs;
    if (dirs && typeof dirs === "object") {
      for (const item of Object.values(dirs)) {
        if (typeof item === "string" && item) {
          roots.add(path.resolve(item));
        } else if (item && typeof item === "object" && typeof (item as any).dir === "string" && (item as any).dir) {
          roots.add(path.resolve((item as any).dir));
        }
      }
    }
    const canonicalRoots: string[] = [];
    for (const root of roots) {
      canonicalRoots.push(await this.canonicalizeForCheck(root));
    }
    return canonicalRoots;
  }

  async validateBackupDir(dir?: string) {
    const resolved = path.resolve(dir ? (path.isAbsolute(dir) ? dir : path.resolve(process.cwd(), "data", dir)) : path.resolve(process.cwd(), "data", DEFAULT_BACKUP_DIR));
    if (resolved === path.parse(resolved).root) {
      throw new Error("备份目录不能为系统根目录");
    }
    const canonical = await this.canonicalizeForCheck(resolved);
    if (canonical === path.parse(canonical).root) {
      throw new Error("备份目录不能为系统根目录");
    }
    const forbiddenRoots = await this.getForbiddenBackupRoots();
    for (const root of forbiddenRoots) {
      if (canonical === root || canonical.startsWith(root + path.sep)) {
        throw new Error("备份目录不能位于网站公开静态目录或上传目录内");
      }
    }
    return resolved;
  }

  async getBackupDir() {
    const setting = await this.getDbBackupSetting();
    const dir = String(setting.backupDir || DEFAULT_BACKUP_DIR).trim() || DEFAULT_BACKUP_DIR;
    const resolvedDir = await this.validateBackupDir(dir);
    return { dir, resolvedDir };
  }

  async saveBackupDir(dir?: string) {
    const normalizedDir = String(dir || DEFAULT_BACKUP_DIR).trim() || DEFAULT_BACKUP_DIR;
    const resolvedDir = await this.validateBackupDir(normalizedDir);
    const setting = await this.getDbBackupSetting();
    setting.backupDir = normalizedDir;
    if (this.sysSettingsService) {
      await this.sysSettingsService.saveSetting(setting);
    }
    return { dir: normalizedDir, resolvedDir };
  }

  private async resolveConfiguredBackupDir() {
    const { dir } = await this.getBackupDir();
    return await this.validateBackupDir(dir);
  }

  private async resolveRequestBackupDir(requestedDir?: string) {
    const backupDir = await this.resolveConfiguredBackupDir();
    if (requestedDir) {
      const requested = await this.validateBackupDir(requestedDir);
      if (requested !== backupDir) {
        throw new Error("只能操作当前配置备份目录中的备份文件");
      }
    }
    return backupDir;
  }

  private async resolveBackupFile(backupDir: string, filename: string) {
    const name = String(filename || "").trim();
    if (!name || name === "." || name === ".." || path.basename(name) !== name || name.includes("\\") || name.includes("\0")) {
      throw new Error("备份文件名不合法");
    }
    const dir = await fs.promises.realpath(await this.canonicalizeForCheck(backupDir)).catch(async () => await this.canonicalizeForCheck(backupDir));
    const filePath = path.join(dir, name);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(filePath);
    } catch (e: any) {
      if (e?.code === "ENOENT") {
        throw new Error("备份文件不存在");
      }
      throw e;
    }
    if (stat.isSymbolicLink()) {
      throw new Error("备份文件不能是符号链接");
    }
    if (!stat.isFile()) {
      throw new Error("备份文件不存在或不是普通文件");
    }
    const real = await fs.promises.realpath(filePath);
    if (!real.startsWith(dir + path.sep)) {
      throw new Error("备份文件路径不安全");
    }
    return { dir: backupDir, filename: name, filePath: real };
  }

  async getBackupInfo() {
    const config = this.getDbBackupConfig();
    let pgDumpAvailable = true;
    if (config.type === "postgres") {
      pgDumpAvailable = await detectPgDumpAvailable();
    }
    return {
      dbType: config.type,
      pgDumpAvailable,
      pgDumpPathRequired: config.type === "postgres" && !pgDumpAvailable,
    };
  }

  private getSignatureSource(signature: { verified: boolean; keyId?: string }, localKeyId?: string | null): "local" | "trusted" | "unknown" {
    if (!signature.verified) {
      return "unknown";
    }
    if (localKeyId && signature.keyId === localKeyId) {
      return "local";
    }
    return "trusted";
  }

  private getEnvelopeSignerTrustFromInfo(keyId: string, localKeyId?: string | null, trustedPublicKeys?: string[]): "local" | "trusted" | "unknown" {
    if (localKeyId && keyId === localKeyId) {
      return "local";
    }
    for (const publicKeyPem of trustedPublicKeys || []) {
      try {
        if (getSigningPublicKeyId(publicKeyPem) === keyId) {
          return "trusted";
        }
      } catch (e) {
        continue;
      }
    }
    return "unknown";
  }

  private buildEnvelopeSummary(result: BackupEnvelopeVerifyResult, innerManifestVerified: boolean): DbBackupEnvelopeSummary | undefined {
    const info = result.verification.info;
    if (!info) {
      return undefined;
    }
    return {
      formatVersion: info.version,
      instanceId: info.instanceId,
      encryptionMode: info.encryptionMode,
      createdAt: info.createdAt,
      keyId: info.keyId,
      publicKeyPem: info.publicKeyPem,
      signerTrust: result.signerTrust,
      signatureVerified: result.verification.valid,
      payloadVerified: result.verification.payloadVerified,
      innerManifestVerified,
    };
  }

  private async inspectFileInfo(filePath: string, filename: string, encryption: "none" | "password" | "key" | "unknown", localKeyId?: string | null, trustedPublicKeys?: string[]) {
    let backupSource = inferBackupSourceFromFilename(filename);
    if (await isBackupEnvelope(filePath)) {
      try {
        const info = await inspectBackupEnvelope(filePath);
        const signerTrust = this.getEnvelopeSignerTrustFromInfo(info.keyId, localKeyId, trustedPublicKeys);
        return {
          signatureSource: info.encryptionMode === "none" ? signerTrust : ("encrypted" as const),
          backupSource,
          format: "envelope" as const,
          envelope: {
            formatVersion: info.version,
            instanceId: info.instanceId,
            encryptionMode: info.encryptionMode,
            createdAt: info.createdAt,
            keyId: info.keyId,
            publicKeyPem: info.publicKeyPem,
            signerTrust,
            signatureVerified: false,
            payloadVerified: false,
            innerManifestVerified: false,
          },
        };
      } catch (e) {
        return { signatureSource: "unknown" as const, backupSource, format: "envelope" as const };
      }
    }
    if (encryption === "password" || encryption === "key") {
      return { signatureSource: "encrypted" as const, backupSource, format: "legacy" as const };
    }
    let signatureSource: "local" | "trusted" | "unknown" = "unknown";
    if (encryption === "none") {
      try {
        const manifest = await readBackupZipManifest(filePath);
        if (manifest?.backup_source) {
          backupSource = manifest.backup_source;
        }
        const signature = verifyBackupManifestSignature(manifest, trustedPublicKeys || []);
        signatureSource = this.getSignatureSource(signature, localKeyId);
      } catch (e) {
        signatureSource = "unknown";
      }
    }
    return { signatureSource, backupSource, format: "legacy" as const };
  }

  async listFiles(req: { dir?: string } = {}) {
    const backupDir = await this.resolveRequestBackupDir(req.dir);
    const directoryTasks = Array.from(manualBackupTasks.values()).filter(task => task.dir === backupDir);
    const activeTasks = directoryTasks.filter(task => task.status !== "completed");
    const listed = await listLocalBackupFiles({ backupDir });
    const localKeyId = (await this.signingService.loadExistingSigningKey())?.keyId;
    const trustedPublicKeys = await this.signingService.getTrustedPublicKeys();
    const files = [];
    for (const file of listed.files) {
      const filePath = path.join(listed.dir, file.name);
      const info = await this.inspectFileInfo(filePath, file.name, file.encryption, localKeyId, trustedPublicKeys);
      files.push({ ...file, source: info.signatureSource, backupSource: info.backupSource, format: info.format, envelope: "envelope" in info ? info.envelope : undefined });
    }
    const taskFiles = activeTasks
      .filter(task => !files.some(file => file.name === task.filename))
      .map(task => ({
        name: task.name,
        size: task.size,
        mtime: task.mtime,
        encryption: "none" as const,
        filenameModified: false,
        source: undefined,
        backupSource: "manual" as const,
        taskId: task.taskId,
        status: task.status === "failed" ? ("failed" as const) : ("running" as const),
        error: task.error,
      }));
    const completedTasks = new Map(directoryTasks.filter(task => task.status === "completed").map(task => [task.filename, task.taskId]));
    const listedFiles = files.map(file => ({ ...file, taskId: completedTasks.get(file.name), status: "completed" as const }));
    const allFiles = [...listedFiles, ...taskFiles].sort((left, right) => Date.parse(right.mtime) - Date.parse(left.mtime));
    return { ...listed, files: allFiles };
  }

  async startBackup(req: DbBackupRunRequest = {}) {
    const dir = await this.resolveRequestBackupDir(req.dir);
    const taskId = crypto.randomUUID();
    const task: DbBackupTaskInfo = {
      taskId,
      name: `manual-backup-${taskId}`,
      status: "running",
      mtime: new Date().toISOString(),
      size: 0,
    };
    const trackedTask = { ...task, dir };
    manualBackupTasks.set(taskId, trackedTask);
    pruneManualBackupTasks();

    const backupRequest = { ...req, dir };
    void this.runBackup(backupRequest)
      .then(result => {
        trackedTask.name = result.filename;
        trackedTask.filename = result.filename;
        trackedTask.size = result.size;
        trackedTask.encryption = result.encryption;
        trackedTask.status = "completed";
        trackedTask.mtime = new Date().toISOString();
        pruneManualBackupTasks();
      })
      .catch(error => {
        trackedTask.status = "failed";
        trackedTask.error = "数据库备份失败，请查看服务日志";
        trackedTask.mtime = new Date().toISOString();
        logger.error(`[db-backup] 手动数据库备份失败 taskId=${taskId}:`, error);
        pruneManualBackupTasks();
      });

    return task;
  }

  async runBackup(req: DbBackupRunRequest) {
    const config = this.getDbBackupConfig();
    const backupDir = await this.resolveRequestBackupDir(req.dir);
    const setting = await this.getDbBackupSetting();
    const backupKey = req.backupKey === undefined ? setting.backupKey || "" : String(req.backupKey || "").trim();
    const backupPassword = req.backupPassword === undefined && !backupKey ? await this.resolveBackupPassword(setting) : req.backupPassword;
    return await runLocalDatabaseBackup({
      config,
      backupDir,
      filePrefix: req.filePrefix ?? setting.backupFilePrefix,
      withUpload: req.withUpload ?? setting.backupWithUpload,
      backupPassword: backupPassword || undefined,
      backupKey: backupKey || undefined,
      retainDays: 0,
      pgDumpPath: req.pgDumpPath ?? setting.backupPgDumpPath,
      allowMysqlEngineCheckFailure: false,
      backupSource: "manual",
      signManifest: manifest => this.signingService.signManifest(manifest),
      signEnvelope: opts => this.signingService.signBackupEnvelope(opts),
      logger,
    });
  }

  private resolveDatabaseFile(manifest: BackupManifest) {
    const files = (manifest.files || []).filter(file => file.name !== "manifest.json" && !/^upload(?:-\d{8})?\//.test(file.name));
    const expectedExt = manifest.database_type === "sqlite" ? ".sqlite" : ".sql";
    return files.find(file => file.name.toLowerCase().endsWith(expectedExt))?.name || files[0]?.name || null;
  }

  async getBackupFileIdentity(req: { dir?: string; filename: string }) {
    const backupDir = await this.resolveRequestBackupDir(req.dir);
    const file = await this.resolveBackupFile(backupDir, req.filename);
    return {
      dir: backupDir,
      filename: file.filename,
      filePath: file.filePath,
    };
  }

  async getBackupFileForDownload(req: { dir?: string; filename: string }) {
    const file = await this.getBackupFileIdentity(req);
    const listed = await listLocalBackupFiles({ backupDir: file.dir });
    if (!listed.files.some(item => item.name === file.filename)) {
      throw new Error("备份文件不存在或不是可下载的备份文件");
    }
    return file;
  }

  async importBackupFile(req: { filename: string; source: NodeJS.ReadableStream }) {
    const filename = String(req.filename || "").trim();
    const lowerFilename = filename.toLowerCase();
    const isEncryptedFile = lowerFilename.endsWith(".zip.enc");
    const isZipFile = lowerFilename.endsWith(".zip");
    const isEnvelopeZipFile = lowerFilename.endsWith(".zip.cdbk");
    const isEnvelopeEncryptedFile = lowerFilename.endsWith(".enc.cdbk");
    if (
      !filename ||
      filename === "." ||
      filename === ".." ||
      path.basename(filename) !== filename ||
      filename.includes("\\") ||
      /[<>:"|?*]/.test(filename) ||
      /[. ]$/.test(filename) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(filename) ||
      /[\x00-\x1f\x7f]/.test(filename) ||
      (!isZipFile && !isEncryptedFile && !isEnvelopeZipFile && !isEnvelopeEncryptedFile)
    ) {
      throw new Error("备份文件名不合法，仅支持ZIP或CDBK Envelope备份文件");
    }

    const backupDir = await this.resolveConfiguredBackupDir();
    await fs.promises.mkdir(backupDir, { recursive: true });
    const resolvedBackupDir = await fs.promises.realpath(backupDir);
    await this.validateBackupDir(resolvedBackupDir);
    const backupPath = path.join(resolvedBackupDir, filename);
    const tempPath = path.join(resolvedBackupDir, `.import-${crypto.randomBytes(12).toString("hex")}.part`);
    const maxBytes = resolveBackupZipLimits().maxArchiveBytes + 1024 * 1024;
    let receivedBytes = 0;
    const sizeLimit = new Transform({
      transform(chunk: Buffer, encoding, callback) {
        receivedBytes += chunk.length;
        if (receivedBytes > maxBytes) {
          callback(new Error("上传的备份文件超过大小限制"));
          return;
        }
        callback(null, chunk);
      },
    });

    try {
      await pipeline(req.source, sizeLimit, fs.createWriteStream(tempPath, { flags: "wx", mode: 0o600 }));
      if (receivedBytes === 0) {
        throw new Error("上传的备份文件为空");
      }
      const encryption = await detectBackupEncryption(tempPath);
      const envelopeContent = await isBackupEnvelope(tempPath);
      if (envelopeContent) {
        if (!isEnvelopeZipFile && !isEnvelopeEncryptedFile) {
          throw new Error("备份文件扩展名与Envelope格式不匹配");
        }
        const envelopeInfo = await inspectBackupEnvelope(tempPath);
        if (isEnvelopeZipFile && envelopeInfo.encryptionMode === "key") {
          throw new Error("备份文件扩展名与加密格式不匹配");
        }
        if (isEnvelopeEncryptedFile && envelopeInfo.encryptionMode !== "key") {
          throw new Error("备份文件扩展名与加密格式不匹配");
        }
        const envelopeVerification = await verifyBackupEnvelope(tempPath);
        if (!envelopeVerification.valid) {
          throw new Error(`备份外层签名校验失败：${envelopeVerification.reason || "签名不匹配"}`);
        }
      } else if (isEnvelopeZipFile || isEnvelopeEncryptedFile) {
        throw new Error("备份文件扩展名与Envelope格式不匹配");
      } else if ((isEncryptedFile && encryption !== "key") || (isZipFile && encryption === "key")) {
        throw new Error("备份文件扩展名与加密格式不匹配");
      }
      await assertBackupArchiveEntry(tempPath);
      try {
        await fs.promises.link(tempPath, backupPath);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") {
          throw new Error(`备份文件已存在：${filename}`);
        }
        if (["EPERM", "ENOSYS", "EXDEV", "EACCES"].includes(String((e as NodeJS.ErrnoException).code || ""))) {
          try {
            await fs.promises.copyFile(tempPath, backupPath, fs.constants.COPYFILE_EXCL);
          } catch (copyError) {
            if ((copyError as NodeJS.ErrnoException).code === "EEXIST") {
              throw new Error(`备份文件已存在：${filename}`);
            }
            await fs.promises.rm(backupPath, { force: true }).catch(() => undefined);
            throw copyError;
          }
        } else {
          throw e;
        }
      }
    } finally {
      await fs.promises.rm(tempPath, { force: true }).catch(() => undefined);
    }

    logger.info(`[db-backup] 已导入数据库备份文件：${backupPath}`);
    return { dir: backupDir, filename };
  }

  private async previewEnvelopeBackup(file: { filename: string; filePath: string }, req: DbBackupPreviewRequest): Promise<DbBackupPreviewResult> {
    const inspected = await inspectBackupEnvelope(file.filePath);
    const encryptionType = inspected.encryptionMode === "none" ? "plain" : inspected.encryptionMode;
    if ((inspected.encryptionMode === "password" && !req.password) || (inspected.encryptionMode === "key" && !req.privateKey)) {
      const verified = await this.signingService.verifyBackupEnvelope(file.filePath);
      if (!verified.verification.valid) {
        throw new Error(`备份外层签名校验失败（${verified.verification.reason || "签名不匹配"}）`);
      }
      return {
        needCredential: true,
        encryption: encryptionType as "password" | "key",
        format: "envelope" as const,
        envelope: this.buildEnvelopeSummary(verified, false),
      };
    }
    return await withTempDir("certd_db_preview_", async tempDir => {
      const payloadPath = path.join(tempDir, "payload.backup");
      const verified = await this.signingService.verifyBackupEnvelope(file.filePath, { extractToPath: payloadPath });
      if (!verified.verification.valid) {
        throw new Error(`备份外层签名校验失败（${verified.verification.reason || "签名不匹配"}）`);
      }
      const actualEncryption = await detectBackupEncryption(payloadPath);
      if (actualEncryption === "unknown" || actualEncryption !== inspected.encryptionMode) {
        throw new Error("备份Envelope声明的加密模式与Payload实际格式不一致");
      }
      const manifest = await readBackupArchiveManifest(payloadPath, {
        password: req.password,
        privateKey: req.privateKey,
        privateKeyPassphrase: req.privateKeyPassphrase,
      });
      const trustedSigningPublicKeys = await this.signingService.getTrustedPublicKeys();
      const internalSigningKey = await this.signingService.loadExistingSigningKey();
      const signature = verifyBackupManifestSignature(manifest, trustedSigningPublicKeys);
      const envelopeInfo = verified.verification.info;
      const manifestSignature = manifest.signature;
      if (!manifestSignature) {
        throw new Error("备份外层签名存在但内部Manifest缺少签名，禁止恢复");
      }
      if (manifestSignature.key_id !== envelopeInfo.keyId || manifestSignature.instance_id !== envelopeInfo.instanceId) {
        throw new Error("备份外层签名与内部Manifest签名的来源身份不一致，禁止恢复");
      }
      const instanceCheck = checkBackupInstanceIdentity({
        current: internalSigningKey ? { instanceId: internalSigningKey.instanceId, keyId: internalSigningKey.keyId } : null,
        signature: manifest.signature,
      });
      return {
        needCredential: false,
        encryption: encryptionType as "plain" | "password" | "key",
        manifest,
        databaseFile: this.resolveDatabaseFile(manifest),
        filenameModified: !isStandardBackupFileName(file.filename),
        signature,
        signatureSource: this.getSignatureSource(signature, internalSigningKey?.keyId),
        instanceCheck,
        format: "envelope" as const,
        envelope: this.buildEnvelopeSummary(verified, true),
      };
    });
  }

  async previewBackup(req: DbBackupPreviewRequest): Promise<DbBackupPreviewResult> {
    const file = await this.getBackupFileIdentity(req);
    if (await isBackupEnvelope(file.filePath)) {
      return await this.previewEnvelopeBackup(file, req);
    }
    const encryption = await detectBackupEncryption(file.filePath);
    if (encryption === "unknown") {
      throw new Error("备份文件格式无效或不是支持的备份归档");
    }
    if (encryption === "password" && !req.password) {
      return {
        needCredential: true,
        encryption: "password" as const,
        format: "legacy" as const,
      };
    }
    if (encryption === "key" && !req.privateKey) {
      return {
        needCredential: true,
        encryption: "key" as const,
        format: "legacy" as const,
      };
    }
    const manifest = await readBackupArchiveManifest(file.filePath, {
      password: req.password,
      privateKey: req.privateKey,
      privateKeyPassphrase: req.privateKeyPassphrase,
    });
    const trustedSigningPublicKeys = await this.signingService.getTrustedPublicKeys();
    const internalSigningKey = await this.signingService.loadExistingSigningKey();
    const signature = verifyBackupManifestSignature(manifest, trustedSigningPublicKeys);
    const instanceCheck = checkBackupInstanceIdentity({
      current: internalSigningKey ? { instanceId: internalSigningKey.instanceId, keyId: internalSigningKey.keyId } : null,
      signature: manifest.signature,
    });
    const encryptionType = encryption === "none" ? "plain" : encryption;
    return {
      needCredential: false,
      encryption: encryptionType as "plain" | "password" | "key",
      manifest,
      databaseFile: this.resolveDatabaseFile(manifest),
      filenameModified: !isStandardBackupFileName(file.filename),
      signature,
      signatureSource: this.getSignatureSource(signature, internalSigningKey?.keyId),
      instanceCheck,
      format: "legacy" as const,
    };
  }

  private async reloadRuntimeSettingsAfterRestore() {
    const cacheKeys = Array.from(cache.keys?.() || []);
    for (const key of cacheKeys) {
      if (String(key).startsWith("settings.")) {
        cache.delete(key);
      }
    }
    if (this.sysSettingsService) {
      if (typeof (this.sysSettingsService as any).backupSecret === "function") {
        await (this.sysSettingsService as any).backupSecret();
      }
      if (typeof (this.sysSettingsService as any).reloadSettings === "function") {
        await (this.sysSettingsService as any).reloadSettings();
      }
    }
    if (this.encryptService && typeof this.encryptService.doInit === "function") {
      await this.encryptService.doInit();
    }
  }

  async restoreBackup(req: DbBackupRestoreRequest) {
    const config = this.getDbBackupConfig();
    const backupDir = await this.resolveRequestBackupDir(req.dir);
    const file = await this.resolveBackupFile(backupDir, req.filename);
    const existingSigningKey = await this.signingService.loadExistingSigningKey();
    const trustedSigningPublicKeys = await this.signingService.getTrustedPublicKeys();
    let preRestoreBackup: { filename: string; path: string } | null = null;
    let preRestoreSigningKey: Awaited<ReturnType<typeof this.signingService.ensureSigningKey>> | null = null;
    let result: Awaited<ReturnType<typeof restoreDatabaseFromBackup>>;
    try {
      result = await restoreDatabaseFromBackup({
        filePath: file.filePath,
        config,
        password: req.password,
        privateKey: req.privateKey,
        privateKeyPassphrase: req.privateKeyPassphrase,
        pgDumpPath: req.pgDumpPath,
        overwriteUploads: req.overwriteUploads === true,
        dataDir: this.dataDir,
        backupDir,
        trustedSigningPublicKeys,
        currentSigningInstanceId: existingSigningKey?.instanceId,
        currentSigningKeyId: existingSigningKey?.keyId,
        acceptInstanceMismatchRisk: req.acceptInstanceMismatchRisk === true,
        acceptUnknownSignerRisk: req.acceptUnknownSignerRisk === true,
        beforeRestore: async () => {
          const signingKey = await this.signingService.ensureSigningKey();
          preRestoreSigningKey = signingKey;
          const backup = await runLocalDatabaseBackup({
            config,
            backupDir,
            filePrefix: DEFAULT_FILE_PREFIX,
            withUpload: true,
            uploadDir: path.join(this.dataDir, "upload"),
            retainDays: 0,
            backupSource: "prerestore",
            signManifest: manifest => this.signingService.signManifest(manifest),
            signEnvelope: opts => this.signingService.signBackupEnvelope(opts),
            logger,
          });
          if (await isBackupEnvelope(backup.path)) {
            const envelopeCheck = await this.signingService.verifyBackupEnvelope(backup.path);
            if (!envelopeCheck.verification.valid) {
              await fs.promises.rm(backup.path, { force: true }).catch(() => undefined);
              throw new Error(`恢复前自动备份外层签名校验失败：${envelopeCheck.verification.reason || "签名不匹配"}`);
            }
          }
          const manifest = await readBackupArchiveManifest(backup.path);
          const signature = verifyBackupManifestSignature(manifest, [signingKey.publicKeyPem]);
          if (!signature.verified) {
            await fs.promises.rm(backup.path, { force: true }).catch(() => undefined);
            throw new Error("恢复前自动备份校验失败，已取消恢复");
          }
          preRestoreBackup = {
            filename: backup.filename,
            path: backup.path,
          };
          logger.info(`[db-backup] 恢复前自动备份完成：${backup.path}`);
        },
        logger,
      });
    } catch (e: any) {
      if (preRestoreBackup && preRestoreSigningKey) {
        const failedBackup = preRestoreBackup;
        const signingKey = preRestoreSigningKey;
        logger.warn(`[db-backup] 数据库恢复失败，开始使用恢复前自动备份回滚：${failedBackup.filename}`);
        try {
          const rollbackTrustedPublicKeys = [...trustedSigningPublicKeys];
          if (!rollbackTrustedPublicKeys.includes(signingKey.publicKeyPem)) {
            rollbackTrustedPublicKeys.push(signingKey.publicKeyPem);
          }
          await restoreDatabaseFromBackup({
            filePath: failedBackup.path,
            config,
            overwriteUploads: req.overwriteUploads === true,
            dataDir: this.dataDir,
            backupDir,
            trustedSigningPublicKeys: rollbackTrustedPublicKeys,
            currentSigningInstanceId: signingKey.instanceId,
            currentSigningKeyId: signingKey.keyId,
            logger,
          });
          logger.info(`[db-backup] 已从恢复前自动备份回滚：${failedBackup.filename}`);
        } catch (rollbackError: any) {
          logger.error(`[db-backup] 恢复前自动备份回滚失败，请手动使用 ${failedBackup.filename} 恢复：${rollbackError?.message || rollbackError}`);
          const criticalError: any = new Error(`${e?.message || e}；自动回滚失败（${rollbackError?.message || rollbackError}），请使用恢复前备份 ${failedBackup.filename} 手动恢复，数据库或上传目录可能处于部分恢复状态`);
          criticalError.restoreCriticalFailure = true;
          throw criticalError;
        }
      }
      throw e;
    }
    const instanceCheck = result.instanceCheck;
    const recoverableAfterRestore = instanceCheck?.status === "same";
    let preRestoreBackupWarning: string | undefined;
    if (preRestoreBackup && !recoverableAfterRestore) {
      preRestoreBackupWarning = `备份实例身份与当前实例不一致（${instanceCheck?.status || "unknown"}），当前实例原有的系统加密密钥和签名密钥可能已被源实例数据库覆盖；如未来需要回退，请使用原实例密钥材料，并导入原实例签名公钥后手动恢复恢复前备份 ${preRestoreBackup.filename}`;
      logger.warn(`[db-backup] 恢复成功但备份实例身份不一致：${preRestoreBackupWarning}`);
    }
    let runtimeReloadWarning: string | undefined;
    try {
      await this.reloadRuntimeSettingsAfterRestore();
    } catch (e: any) {
      runtimeReloadWarning = `恢复后自动重载系统设置和加密密钥失败（${e?.message || e}），请立即重启 Certd，重启前请勿继续执行备份或恢复操作`;
      logger.error(`[db-backup] ${runtimeReloadWarning}`);
    }
    return {
      ...result,
      runtimeReloadWarning,
      preRestoreBackup: preRestoreBackup
        ? {
            ...preRestoreBackup,
            recoverableAfterRestore,
            warning: preRestoreBackupWarning,
          }
        : null,
    };
  }

  async deleteBackupFile(req: { dir?: string; filename: string }) {
    const backupDir = await this.resolveRequestBackupDir(req.dir);
    const file = await this.resolveBackupFile(backupDir, req.filename);
    await assertBackupArchiveEntry(file.filePath);
    await fs.promises.unlink(file.filePath);
    logger.info(`[db-backup] 已删除备份文件：${file.filePath}`);
    return { filename: file.filename };
  }

  async getSigningKeys() {
    return await this.signingService.listSigningKeys();
  }

  async importTrustedSigningKey(req: { publicKey?: string; remark?: string }) {
    const importedKey = await this.signingService.importTrustedSigningKey(String(req?.publicKey || ""), req?.remark);
    return {
      importedKey,
      ...(await this.signingService.listSigningKeys()),
    };
  }

  async updateTrustedSigningKeyRemark(req: { keyId?: string; remark?: string }) {
    const keyId = String(req?.keyId || "");
    if (!keyId) {
      throw new Error("缺少签名公钥指纹");
    }
    const updatedKey = await this.signingService.updateTrustedSigningKeyRemark(keyId, String(req?.remark ?? ""));
    return {
      updatedKey,
      ...(await this.signingService.listSigningKeys()),
    };
  }

  async deleteTrustedSigningKey(req: { keyId?: string }) {
    const keyId = String(req?.keyId || "");
    if (!keyId) {
      throw new Error("缺少签名公钥指纹");
    }
    await this.signingService.removeTrustedSigningKey(keyId);
    return await this.signingService.listSigningKeys();
  }

  private normalizeScheduleCron(value?: string) {
    let cron = String(value ?? "").trim();
    if (!cron) {
      return "";
    }
    if (cron.startsWith("* * ")) {
      cron = "0 0 " + cron.substring(4);
    } else if (cron.startsWith("* ")) {
      cron = "0 " + cron.substring(2);
    }
    try {
      parser.parseExpression(cron);
    } catch (e) {
      throw new Error("定时备份Cron表达式无效");
    }
    return cron;
  }

  private normalizeScheduleMaxBackupCount(value: any) {
    if (value == null || value === "") {
      return 0;
    }
    const count = Number(value);
    if (!Number.isInteger(count) || count < 0) {
      throw new Error("最多保留备份数量必须是非负整数");
    }
    return count;
  }

  private async resolveBackupPassword(setting: DbBackupSetting) {
    if (!setting.backupPasswordEncrypted) {
      return "";
    }
    try {
      await this.ensureEncryptorReady();
      return this.encryptService.decrypt(setting.backupPasswordEncrypted);
    } catch (e) {
      logger.error("[db-backup] 备份密码解密失败（BACKUP_PASSWORD_DECRYPT_FAILED），请检查系统加密密钥是否变化并重新设置ZIP密码");
      throw new Error("备份密码无法解密，请检查系统加密密钥是否变化，并在系统设置-备份与恢复中重新设置ZIP密码");
    }
  }

  async getBackupSchedule() {
    const setting = await this.getDbBackupSetting();
    const backupKey = setting.backupKey || "";
    const backupDir = await this.getBackupDir();
    let encryption: NonNullable<DbBackupScheduleRequest["encryption"]> = "none";
    if (backupKey) {
      encryption = "key";
    } else if (setting.backupPasswordEncrypted) {
      encryption = "password";
    }
    let backupPasswordInvalid = false;
    if (encryption === "password") {
      try {
        await this.resolveBackupPassword(setting);
      } catch (e) {
        backupPasswordInvalid = true;
      }
    }
    return {
      backupDir: backupDir.dir,
      resolvedDir: backupDir.resolvedDir,
      cron: setting.scheduleCron || "",
      filePrefix: setting.backupFilePrefix || DEFAULT_FILE_PREFIX,
      withUpload: setting.backupWithUpload !== false,
      encryption,
      backupKey,
      hasBackupPassword: Boolean(setting.backupPasswordEncrypted),
      backupPasswordInvalid,
      pgDumpPath: setting.backupPgDumpPath || "",
      retainDays: Number(setting.scheduleRetainDays || 0),
      maxBackupCount: Number(setting.scheduleMaxBackupCount || 0),
    };
  }

  async saveBackupSchedule(req: DbBackupScheduleRequest) {
    const setting = await this.getDbBackupSetting();
    const backupDir = String(req.backupDir ?? setting.backupDir ?? DEFAULT_BACKUP_DIR).trim() || DEFAULT_BACKUP_DIR;
    await this.validateBackupDir(backupDir);
    const cron = this.normalizeScheduleCron(req.cron);
    const filePrefix = normalizeBackupFilePrefix(req.filePrefix);
    const pgDumpPath = String(req.pgDumpPath || "").trim();
    const retainDays = normalizeRetainDays(req.retainDays);
    const maxBackupCount = this.normalizeScheduleMaxBackupCount(req.maxBackupCount);
    const encryption = req.encryption;
    if (encryption !== undefined && encryption !== "none" && encryption !== "password" && encryption !== "key") {
      throw new Error("备份加密方式无效");
    }
    let backupKey = "";
    if (encryption === undefined || encryption === "key") {
      backupKey = req.backupKey === undefined ? setting.backupKey || "" : String(req.backupKey || "").trim();
      if (backupKey) {
        loadBackupPublicKey(backupKey);
      } else if (encryption === "key") {
        throw new Error("请输入备份加密 RSA 公钥");
      }
    }
    let backupPasswordEncrypted = setting.backupPasswordEncrypted;
    const newPassword = String(req.backupPassword || "");
    if (encryption === "none" || encryption === "key" || req.clearBackupPassword === true) {
      backupPasswordEncrypted = "";
    } else if (newPassword) {
      await this.ensureEncryptorReady();
      backupPasswordEncrypted = this.encryptService.encrypt(newPassword);
    }
    if (encryption === "password") {
      if (!backupPasswordEncrypted) {
        throw new Error("请输入备份 ZIP 密码");
      }
      if (!newPassword) {
        await this.resolveBackupPassword(setting);
      }
    }
    setting.backupDir = backupDir;
    setting.backupFilePrefix = filePrefix;
    setting.backupWithUpload = req.withUpload !== false;
    setting.backupKey = backupKey;
    setting.backupPasswordEncrypted = backupPasswordEncrypted;
    setting.backupPgDumpPath = pgDumpPath;
    setting.scheduleCron = cron;
    setting.scheduleRetainDays = retainDays;
    setting.scheduleMaxBackupCount = maxBackupCount;
    if (this.sysSettingsService) {
      await this.sysSettingsService.saveSetting(setting);
    }
    this.applyBackupSchedule(setting);
    return await this.getBackupSchedule();
  }

  applyBackupSchedule(setting: DbBackupSetting) {
    if (!this.cron) {
      return;
    }
    const name = "databaseBackup";
    this.cron.remove(name);
    const cron = String(setting.scheduleCron || "").trim();
    if (!cron) {
      return;
    }
    this.cron.register({
      name,
      cron,
      job: async () => {
        logger.info("[db-backup] 开始执行系统定时数据库备份");
        const res = await this.runScheduledBackup();
        logger.info(`[db-backup] 系统定时数据库备份完成：${res.filename}`);
      },
    });
  }

  async reloadBackupSchedule() {
    const setting = await this.getDbBackupSetting();
    this.applyBackupSchedule(setting);
  }

  private async pruneScheduledBackupFiles(backupDir: string, filePrefix: string, maxBackupCount: number) {
    if (maxBackupCount <= 0) {
      return;
    }
    const token = `${filePrefix}_timer_`;
    const entries = await fs.promises.readdir(backupDir, { withFileTypes: true });
    const candidates: Array<{ file: string; filePath: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      const isBackupFile = entry.name.endsWith(".dump") || entry.name.endsWith(".zip") || entry.name.endsWith(".zip.enc") || entry.name.endsWith(".zip.cdbk") || entry.name.endsWith(".enc.cdbk");
      if (!entry.name.startsWith(token) || !isBackupFile) {
        continue;
      }
      const filePath = path.join(backupDir, entry.name);
      try {
        const stat = await fs.promises.stat(filePath);
        if (stat.isFile()) {
          candidates.push({ file: entry.name, filePath, mtimeMs: stat.mtimeMs });
        }
      } catch (e) {
        // ignore disappeared files
      }
    }
    if (candidates.length <= maxBackupCount) {
      return;
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of candidates.slice(maxBackupCount)) {
      await fs.promises.unlink(item.filePath).catch(e => logger.warn(`[db-backup] 删除超过保留数量的定时备份失败：${item.filePath}，${e?.message || e}`));
      logger.info(`[db-backup] 删除超过保留数量的定时备份：${item.filePath}`);
    }
  }

  async runScheduledBackup() {
    const setting = await this.getDbBackupSetting();
    const config = this.getDbBackupConfig();
    const backupDir = await this.resolveConfiguredBackupDir();
    const filePrefix = normalizeBackupFilePrefix(setting.backupFilePrefix);
    const retainDays = normalizeRetainDays(setting.scheduleRetainDays);
    const maxBackupCount = this.normalizeScheduleMaxBackupCount(setting.scheduleMaxBackupCount);
    const backupKey = setting.backupKey || "";
    const backupPassword = backupKey ? "" : await this.resolveBackupPassword(setting);
    const result = await runLocalDatabaseBackup({
      config,
      backupDir,
      filePrefix,
      withUpload: setting.backupWithUpload !== false,
      backupPassword: backupPassword || undefined,
      backupKey: backupKey || undefined,
      retainDays,
      pgDumpPath: setting.backupPgDumpPath || undefined,
      allowMysqlEngineCheckFailure: false,
      backupSource: "timer",
      signManifest: manifest => this.signingService.signManifest(manifest),
      signEnvelope: opts => this.signingService.signBackupEnvelope(opts),
      logger,
    });
    await this.pruneScheduledBackupFiles(backupDir, filePrefix, maxBackupCount);
    return result;
  }
}
