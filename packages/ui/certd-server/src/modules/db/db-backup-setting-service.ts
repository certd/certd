import fs from "node:fs";
import path from "node:path";
import parser from "cron-parser";
import { Config, Inject, Provide, Scope, ScopeEnum } from "@midwayjs/core";
import { cache, logger } from "@certd/basic";
import { BaseSettings, EncryptService, SysSettingsService } from "@certd/lib-server";
import { DbAdapter } from "./index.js";
import { Cron } from "../cron/cron.js";
import { enterRestoreMaintenance, leaveRestoreMaintenance, restoreMaintenance } from "./backup/maintenance.js";
import {
  DEFAULT_BACKUP_DIR,
  DEFAULT_FILE_PREFIX,
  DbBackupSigningService,
  assertBackupZipManifestEntry,
  checkBackupInstanceIdentity,
  detectLocalBackupEncryption,
  detectPgDumpAvailable,
  inferBackupSourceFromFilename,
  listLocalBackupFiles,
  loadBackupPublicKey,
  normalizeBackupFilePrefix,
  normalizeRetainDays,
  previewBackupArchive,
  readBackupZipManifest,
  resolveBackupFile,
  restoreDatabaseFromBackup,
  runLocalDatabaseBackup,
  verifyBackupManifestSignature,
  verifyBackupRsaKeyPair,
} from "./backup/index.js";

export class DbBackupSetting extends BaseSettings {
  static __key__ = "sys.db.backup";
  static __title__ = "数据库备份设置";
  backupDir = DEFAULT_BACKUP_DIR;
  scheduleCron = "";
  scheduleFilePrefix = DEFAULT_FILE_PREFIX;
  scheduleWithUpload = true;
  scheduleBackupKey = "";
  schedulePasswordEncrypted = "";
  schedulePgDumpPath = "";
  scheduleRetainDays = 0;
  scheduleMaxBackupCount = 0;
}

const KEY_ARCHIVE_MAGIC = Buffer.from("CDBKKEY1", "ascii");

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

export type DbBackupRestoreRequest = DbBackupPreviewRequest & {
  pgDumpPath?: string;
  overwriteUploads?: boolean;
  acceptInstanceMismatchRisk?: boolean;
};

export type DbBackupScheduleRequest = {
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

  async getDbBackupSetting(): Promise<DbBackupSetting> {
    if (!this.sysSettingsService) {
      return new DbBackupSetting();
    }
    return await this.sysSettingsService.getSetting<DbBackupSetting>(DbBackupSetting);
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

  private async ensureEncryptorReady() {
    if (!this.encryptService.encryptor) {
      await this.encryptService.doInit();
    }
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

  async getBackupSchedule() {
    const setting = await this.getDbBackupSetting();
    return {
      cron: setting.scheduleCron || "",
      filePrefix: setting.scheduleFilePrefix || DEFAULT_FILE_PREFIX,
      withUpload: setting.scheduleWithUpload !== false,
      backupKey: setting.scheduleBackupKey || "",
      hasBackupPassword: Boolean(setting.schedulePasswordEncrypted),
      pgDumpPath: setting.schedulePgDumpPath || "",
      retainDays: Number(setting.scheduleRetainDays || 0),
      maxBackupCount: Number(setting.scheduleMaxBackupCount || 0),
    };
  }

  async saveBackupSchedule(req: DbBackupScheduleRequest) {
    const setting = await this.getDbBackupSetting();
    const cron = this.normalizeScheduleCron(req.cron);
    const filePrefix = normalizeBackupFilePrefix(req.filePrefix);
    const retainDays = normalizeRetainDays(req.retainDays);
    const maxBackupCount = this.normalizeScheduleMaxBackupCount(req.maxBackupCount);
    const backupKey = String(req.backupKey || "").trim();
    if (backupKey) {
      loadBackupPublicKey(backupKey);
    }
    if (req.clearBackupPassword === true) {
      setting.schedulePasswordEncrypted = "";
    }
    const newPassword = String(req.backupPassword || "");
    if (newPassword) {
      await this.ensureEncryptorReady();
      setting.schedulePasswordEncrypted = this.encryptService.encrypt(newPassword);
    }
    if (cron && !backupKey && !setting.schedulePasswordEncrypted) {
      throw new Error("定时备份必须配置ZIP密码或RSA公钥加密");
    }
    setting.scheduleCron = cron;
    setting.scheduleFilePrefix = filePrefix;
    setting.scheduleWithUpload = req.withUpload !== false;
    setting.scheduleBackupKey = backupKey;
    setting.schedulePgDumpPath = String(req.pgDumpPath || "").trim();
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
        logger.info(`[db-backup] 系统定时数据库备份完成：${res.filename}（加密:${res.encryption}）`);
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
    const token = `${filePrefix}_pipeline_`;
    const entries = await fs.promises.readdir(backupDir, { withFileTypes: true });
    const candidates: Array<{ file: string; filePath: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      const name = entry.name;
      const isBackupFile = name.endsWith(".dump") || name.endsWith(".zip") || name.endsWith(".zip.enc");
      if (!name.startsWith(token) || !isBackupFile) {
        continue;
      }
      const filePath = path.join(backupDir, name);
      try {
        const stat = await fs.promises.stat(filePath);
        if (stat.isFile()) {
          candidates.push({ file: name, filePath, mtimeMs: stat.mtimeMs });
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
    let backupPassword = "";
    if (setting.schedulePasswordEncrypted) {
      await this.ensureEncryptorReady();
      backupPassword = this.encryptService.decrypt(setting.schedulePasswordEncrypted);
    }
    const filePrefix = normalizeBackupFilePrefix(setting.scheduleFilePrefix);
    const retainDays = normalizeRetainDays(setting.scheduleRetainDays);
    const maxBackupCount = this.normalizeScheduleMaxBackupCount(setting.scheduleMaxBackupCount);
    const result = await runLocalDatabaseBackup({
      config,
      backupDir,
      filePrefix,
      withUpload: setting.scheduleWithUpload !== false,
      backupPassword: backupPassword || undefined,
      backupKey: setting.scheduleBackupKey || undefined,
      retainDays,
      pgDumpPath: setting.schedulePgDumpPath || undefined,
      allowMysqlEngineCheckFailure: false,
      backupSource: "pipeline",
      signManifest: manifest => this.signingService.signManifest(manifest),
      logger,
    });
    await this.pruneScheduledBackupFiles(backupDir, filePrefix, maxBackupCount);
    return result;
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

  private async reloadRuntimeSettingsAfterRestore() {
    const cacheKeys = Array.from(cache.keys?.() || []);
    for (const key of cacheKeys) {
      if (String(key).startsWith("settings.")) {
        cache.delete(key);
      }
    }
    if (this.sysSettingsService) {
      if (typeof this.sysSettingsService.backupSecret === "function") {
        await this.sysSettingsService.backupSecret();
      }
      if (typeof this.sysSettingsService.reloadSettings === "function") {
        await this.sysSettingsService.reloadSettings();
      }
    }
    if (this.encryptService && typeof this.encryptService.doInit === "function") {
      await this.encryptService.doInit();
    }
  }

  private async isKeyEncryptedBackupFile(filePath: string, fileSize: number) {
    if (fileSize < 28 + 16) {
      return false;
    }
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(filePath, "r");
      try {
        const header = Buffer.alloc(28);
        const { bytesRead } = await handle.read(header, 0, 28, 0);
        if (bytesRead !== 28 || !header.subarray(0, 8).equals(KEY_ARCHIVE_MAGIC)) {
          return false;
        }
        const version = header.readUInt8(8);
        const cipher = header.readUInt8(9);
        const keyAlg = header.readUInt8(10);
        const wrappedKeyLength = header.readUInt32LE(12);
        if (version !== 1 || cipher !== 1 || keyAlg !== 1 || wrappedKeyLength <= 0 || wrappedKeyLength > 16 * 1024) {
          return false;
        }
        return fileSize >= 28 + wrappedKeyLength + 16;
      } finally {
        await handle.close();
      }
    } catch (e) {
      return false;
    }
  }

  private async assertDeletableBackupFile(filePath: string) {
    const encryption = await detectLocalBackupEncryption(filePath);
    if (encryption === "unknown") {
      throw new Error("目标文件不是有效的备份文件，禁止删除");
    }
    if (encryption === "key") {
      const stat = await fs.promises.lstat(filePath);
      const valid = await this.isKeyEncryptedBackupFile(filePath, stat.size);
      if (!valid) {
        throw new Error("目标文件不是有效的备份文件，禁止删除");
      }
      return;
    }
    await assertBackupZipManifestEntry(filePath);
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
    const forbiddenRoots = await this.getForbiddenBackupRoots();
    for (const root of forbiddenRoots) {
      if (canonical === root || canonical.startsWith(root + path.sep)) {
        throw new Error("备份目录不能位于网站公开静态目录或上传目录内");
      }
    }
    return resolved;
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

  private async inspectFileSignatureInfo(filePath: string, filename: string, encryption: string, localKeyId?: string | null, trustedSigningPublicKeys?: string[]) {
    let backupSource = inferBackupSourceFromFilename(filename);
    let signatureSource: "local" | "trusted" | "unknown" = "unknown";
    try {
      if (encryption === "none") {
        const manifest = await readBackupZipManifest(filePath);
        if (manifest?.backup_source) {
          backupSource = manifest.backup_source;
        }
        const signature = verifyBackupManifestSignature(manifest, trustedSigningPublicKeys || []);
        signatureSource = this.getSignatureSource(signature, localKeyId);
      } else if (encryption === "key") {
        const config = this.getDbBackupConfig();
        const internalSigningKey = await this.signingService.loadExistingSigningKey();
        if (internalSigningKey) {
          const preview = await previewBackupArchive({
            filePath,
            filename: path.basename(filePath),
            fallbackPrivateKey: internalSigningKey.privateKeyPem,
            currentDbType: config.type,
            trustedSigningPublicKeys,
            logger,
          });
          if (!preview.needCredential && "signature" in preview) {
            if (preview.manifest?.backup_source) {
              backupSource = preview.manifest.backup_source;
            }
            signatureSource = this.getSignatureSource(preview.signature, localKeyId);
          }
        }
      }
    } catch (e) {
      signatureSource = "unknown";
    }
    return { signatureSource, backupSource };
  }

  async listFiles(req: { dir?: string } = {}) {
    const backupDir = await this.resolveRequestBackupDir(req.dir);
    const listed = await listLocalBackupFiles({ backupDir });
    const localKeyId = (await this.signingService.loadExistingSigningKey())?.keyId;
    const trustedSigningPublicKeys = await this.signingService.getTrustedPublicKeys();
    const files = [];
    for (const file of listed.files) {
      const filePath = path.join(listed.dir, file.name);
      const info = await this.inspectFileSignatureInfo(filePath, file.name, file.encryption, localKeyId, trustedSigningPublicKeys);
      files.push({ ...file, source: info.signatureSource, backupSource: info.backupSource });
    }
    return { ...listed, files };
  }

  async prepareBackupDownload(req: { dir?: string; filename: string }) {
    const backupDir = await this.resolveRequestBackupDir(req.dir);
    const file = await resolveBackupFile(backupDir, req.filename);
    const encryption = await detectLocalBackupEncryption(file.filePath);
    if (encryption !== "password" && encryption !== "key") {
      throw new Error("未加密备份不支持在系统设置中下载导出，请自行到备份目录复制");
    }
    return {
      filename: file.filename,
      filePath: file.filePath,
      encryption,
    };
  }

  async deleteBackupFile(req: { dir?: string; filename: string }) {
    const backupDir = await this.resolveRequestBackupDir(req.dir);
    const file = await resolveBackupFile(backupDir, req.filename);
    await this.assertDeletableBackupFile(file.filePath);
    await fs.promises.unlink(file.filePath);
    logger.info(`[db-backup] 已删除备份文件：${file.filePath}`);
    return { filename: file.filename };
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

  async runBackup(req: DbBackupRunRequest) {
    const config = this.getDbBackupConfig();
    const backupDir = await this.resolveRequestBackupDir(req.dir);
    return await runLocalDatabaseBackup({
      config,
      backupDir,
      filePrefix: req.filePrefix,
      withUpload: req.withUpload,
      backupPassword: req.backupPassword,
      backupKey: req.backupKey,
      retainDays: 0,
      pgDumpPath: req.pgDumpPath,
      allowMysqlEngineCheckFailure: false,
      backupSource: "manual",
      signManifest: manifest => this.signingService.signManifest(manifest),
      logger,
    });
  }

  async previewBackup(req: DbBackupPreviewRequest) {
    const config = this.getDbBackupConfig();
    const backupDir = await this.resolveRequestBackupDir(req.dir);
    const file = await resolveBackupFile(backupDir, req.filename);
    const trustedSigningPublicKeys = await this.signingService.getTrustedPublicKeys();
    const internalSigningKey = await this.signingService.loadExistingSigningKey();
    const pendingAutoBackupKeys = this.signingService.getPendingAutoBackupKeys();
    const fallbackPrivateKeys = [internalSigningKey?.privateKeyPem, ...pendingAutoBackupKeys.map(item => item.privateKeyPem)].filter(Boolean) as string[];
    const preview = await previewBackupArchive({
      filePath: file.filePath,
      filename: file.filename,
      password: req.password,
      privateKey: req.privateKey,
      privateKeyPassphrase: req.privateKeyPassphrase,
      fallbackPrivateKey: internalSigningKey?.privateKeyPem,
      fallbackPrivateKeys,
      currentDbType: config.type,
      trustedSigningPublicKeys,
      logger,
    });
    if (preview.needCredential || !("signature" in preview)) {
      return preview;
    }
    const instanceCheck = checkBackupInstanceIdentity({
      current: internalSigningKey ? { instanceId: internalSigningKey.instanceId, keyId: internalSigningKey.keyId } : null,
      signature: preview.manifest?.signature,
    });
    return {
      ...preview,
      signatureSource: this.getSignatureSource(preview.signature, internalSigningKey?.keyId),
      instanceCheck,
    };
  }

  async restoreBackup(req: DbBackupRestoreRequest) {
    const markerPath = path.join(path.resolve(this.dataDir), ".db-restore-critical.json");
    const wasCritical = Boolean(restoreMaintenance.getCriticalReason());
    await enterRestoreMaintenance();
    let keepMaintenance = false;
    try {
      const result = await this.restoreBackupInternal(req);
      restoreMaintenance.clearCriticalFailure(markerPath);
      return result;
    } catch (e: any) {
      const criticalFailure = e?.restoreCriticalFailure === true;
      if (criticalFailure || wasCritical) {
        keepMaintenance = true;
        let reason = String(e?.message || e);
        if (wasCritical && !criticalFailure) {
          reason = `故障保护状态下重试恢复失败：${reason}`;
        }
        restoreMaintenance.enterCriticalFailure(reason, markerPath);
        e.message = `${reason}；系统已进入写入保护状态，需人工检查数据库和上传目录并手动处理`;
      }
      throw e;
    } finally {
      if (!keepMaintenance) {
        leaveRestoreMaintenance();
      }
    }
  }

  private async restoreBackupInternal(req: DbBackupRestoreRequest) {
    const config = this.getDbBackupConfig();
    const backupDir = await this.resolveRequestBackupDir(req.dir);
    const file = await resolveBackupFile(backupDir, req.filename);
    // 恢复前自动备份使用实例签名密钥对加密，首次使用时生成，已存在则复用
    const existingSigningKey = await this.signingService.loadExistingSigningKey();
    const pendingAutoBackupKeys = this.signingService.getPendingAutoBackupKeys();
    const fallbackPrivateKeys = [existingSigningKey?.privateKeyPem, ...pendingAutoBackupKeys.map(item => item.privateKeyPem)].filter(Boolean) as string[];
    const trustedSigningPublicKeys = await this.signingService.getTrustedPublicKeys();
    let rollbackTrustedSigningPublicKeys = trustedSigningPublicKeys;
    let preRestoreBackup: { filename: string; path: string; encryption: string } | null = null;
    let preRestorePrivateKey: string | null = null;
    let preRestoreSigningKey: { privateKeyPem: string; publicKeyPem: string; keyId: string; instanceId: string; signer: string } | null = null;
    let rollbackSigningKey: { instanceId: string; keyId: string } | null = null;
    let result: Awaited<ReturnType<typeof restoreDatabaseFromBackup>>;
    try {
      result = await restoreDatabaseFromBackup({
        filePath: file.filePath,
        config,
        password: req.password,
        privateKey: req.privateKey,
        privateKeyPassphrase: req.privateKeyPassphrase,
        fallbackPrivateKey: existingSigningKey?.privateKeyPem,
        fallbackPrivateKeys,
        pgDumpPath: req.pgDumpPath,
        overwriteUploads: req.overwriteUploads === true,
        dataDir: this.dataDir,
        backupDir,
        trustedSigningPublicKeys,
        currentSigningInstanceId: existingSigningKey?.instanceId,
        currentSigningKeyId: existingSigningKey?.keyId,
        acceptInstanceMismatchRisk: req.acceptInstanceMismatchRisk === true,
        beforeRestore: async () => {
          logger.info("[db-backup] 恢复前自动备份使用实例签名密钥对的RSA公钥加密");
          const signingKey = await this.signingService.ensureSigningKey();
          preRestoreSigningKey = signingKey;
          rollbackSigningKey = { instanceId: signingKey.instanceId, keyId: signingKey.keyId };
          rollbackTrustedSigningPublicKeys = await this.signingService.getTrustedPublicKeys();
          const backup = await runLocalDatabaseBackup({
            config,
            backupDir,
            filePrefix: DEFAULT_FILE_PREFIX,
            withUpload: true,
            uploadDir: path.join(this.dataDir, "upload"),
            backupKey: signingKey.publicKeyPem,
            retainDays: 0,
            backupSource: "prerestore",
            signManifest: manifest => this.signingService.signManifest(manifest),
            logger,
          });
          const actualPreRestoreEncryption = await detectLocalBackupEncryption(backup.path);
          if (backup.encryption !== "key" || actualPreRestoreEncryption !== "key" || !backup.filename.endsWith("-encrypt.zip.enc")) {
            await fs.promises.rm(backup.path, { force: true }).catch(() => undefined);
            throw new Error("恢复前自动备份未按要求使用实例密钥加密，已取消恢复");
          }
          const preview = await previewBackupArchive({
            filePath: backup.path,
            filename: backup.filename,
            privateKey: signingKey.privateKeyPem,
            currentDbType: config.type,
            trustedSigningPublicKeys: rollbackTrustedSigningPublicKeys,
            logger,
          });
          if (preview.needCredential || !("signature" in preview) || !preview.signature?.verified) {
            await fs.promises.rm(backup.path, { force: true }).catch(() => undefined);
            throw new Error("恢复前自动备份校验失败，已取消恢复");
          }
          preRestoreBackup = {
            filename: backup.filename,
            path: backup.path,
            encryption: backup.encryption,
          };
          preRestorePrivateKey = signingKey.privateKeyPem;
          logger.info(`[db-backup] 恢复前自动加密备份完成：${backup.path}`);
        },
        logger,
      });
    } catch (e: any) {
      if (e?.restoreCriticalFailure === true) {
        logger.error(`[db-backup] 数据库恢复进入严重故障状态，保留恢复材料和恢复前自动备份供人工处理：${preRestoreBackup?.filename || "无"}`);
        throw e;
      }
      if (preRestoreBackup && preRestorePrivateKey) {
        logger.warn(`[db-backup] 数据库恢复失败，开始使用恢复前自动备份回滚：${preRestoreBackup.filename}`);
        try {
          await restoreDatabaseFromBackup({
            filePath: preRestoreBackup.path,
            config,
            privateKey: preRestorePrivateKey,
            overwriteUploads: req.overwriteUploads === true,
            dataDir: this.dataDir,
            backupDir,
            trustedSigningPublicKeys: rollbackTrustedSigningPublicKeys,
            currentSigningInstanceId: rollbackSigningKey?.instanceId,
            currentSigningKeyId: rollbackSigningKey?.keyId,
            logger,
          });
          logger.info(`[db-backup] 已从恢复前自动备份回滚：${preRestoreBackup.filename}`);
        } catch (rollbackError: any) {
          logger.error(`[db-backup] 恢复前自动备份回滚失败，请手动使用 ${preRestoreBackup.filename} 恢复：${rollbackError?.message || rollbackError}`);
          const criticalError: any = new Error(
            `${e?.message || e}；自动回滚失败（${rollbackError?.message || rollbackError}），请使用恢复前备份 ${preRestoreBackup.filename} 手动恢复，数据库或上传目录可能处于部分恢复状态`
          );
          criticalError.restoreCriticalFailure = true;
          throw criticalError;
        }
      }
      throw e;
    }
    const instanceCheck = result.instanceCheck;
    const recoverableAfterRestore = instanceCheck?.status === "same";
    let preRestoreBackupWarning: string | undefined;
    let pendingAutoBackupKeyInMemory = false;
    if (preRestoreBackup && !recoverableAfterRestore) {
      if (preRestoreSigningKey) {
        this.signingService.setPendingAutoBackupKey(preRestoreSigningKey);
        pendingAutoBackupKeyInMemory = true;
      }
      preRestoreBackupWarning = `备份实例身份与当前实例不一致（${instanceCheck?.status || "unknown"}），当前实例原有的系统加密密钥可能已被源实例数据库覆盖，本次恢复前自动备份可能无法再由恢复后的数据库中的密钥解密。自动备份密钥已临时载入当前进程内存，重启前可用于回退；确认无需回退后请立即重启 Certd 以销毁内存中的密钥。若需长期保留，请提前离线保存当前实例的完整数据库、系统加密密钥及必要的密钥材料。`;
      logger.warn(`[db-backup] 恢复成功但备份实例身份不一致：${preRestoreBackupWarning} 恢复前备份：${preRestoreBackup.filename}`);
    }
    let runtimeReloadWarning: string | undefined;
    try {
      await this.reloadRuntimeSettingsAfterRestore();
    } catch (e: any) {
      runtimeReloadWarning = `恢复后自动重载系统加密密钥失败（${e?.message || e}），请立即重启 Certd，重启前请勿继续执行备份或恢复操作`;
      logger.error(`[db-backup] ${runtimeReloadWarning}`);
    }
    return {
      ...result,
      pendingAutoBackupKeyInMemory,
      pendingAutoBackupKeyCount: this.signingService.getPendingAutoBackupKeys().length,
      runtimeReloadWarning,
      preRestoreBackup: preRestoreBackup
        ? {
            ...preRestoreBackup,
            recoverableAfterRestore,
            pendingAutoBackupKeyInMemory,
            warning: preRestoreBackupWarning,
          }
        : null,
    };
  }

  async getSigningKeys() {
    return await this.signingService.listSigningKeys();
  }

  async recordEncryptionPublicKey(req: { publicKey?: string; remark?: string }) {
    const publicKey = String(req?.publicKey || "").trim();
    if (!publicKey.includes("-----BEGIN")) {
      throw new Error("请提供PEM格式的备份加密公钥");
    }
    const recordedKey = await this.signingService.recordEncryptionPublicKey({ ...req, publicKey });
    return {
      recordedKey,
      ...(await this.signingService.listSigningKeys()),
    };
  }

  async importTrustedSigningKey(req: { publicKey?: string; remark?: string }) {
    const importedKey = await this.signingService.importTrustedSigningKey(String(req?.publicKey || ""), req?.remark);
    const keys = await this.signingService.listSigningKeys();
    return {
      importedKey,
      local: keys.local,
      imported: keys.imported,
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

  verifyKeyPair(req: { publicKey?: string; privateKey?: string; passphrase?: string }) {
    const publicKey = String(req?.publicKey || "").trim();
    const privateKey = String(req?.privateKey || "");
    if (!publicKey) {
      throw new Error("请先填写或生成RSA公钥");
    }
    if (!privateKey.trim()) {
      throw new Error("请输入需要校验的RSA私钥");
    }
    if (!publicKey.includes("-----BEGIN") || !privateKey.includes("-----BEGIN")) {
      throw new Error("仅支持粘贴PEM格式公钥和私钥进行校验");
    }
    const matched = verifyBackupRsaKeyPair(publicKey, privateKey, req?.passphrase ? String(req.passphrase) : undefined);
    return { matched };
  }
}
