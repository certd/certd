import fs from "node:fs";
import path from "node:path";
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
  inferBackupSourceFromFilename,
  isStandardBackupFileName,
  listLocalBackupFiles,
  loadBackupPublicKey,
  normalizeBackupFilePrefix,
  normalizeRetainDays,
  readBackupArchiveManifest,
  readBackupZipManifest,
  restoreDatabaseFromBackup,
  runLocalDatabaseBackup,
  verifyBackupManifestSignature,
} from "./backup/index.js";
import type { BackupManifest } from "./backup/archive.js";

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

  private async inspectFileInfo(
    filePath: string,
    filename: string,
    encryption: "none" | "password" | "key" | "unknown",
    localKeyId?: string | null,
    trustedPublicKeys?: string[]
  ) {
    let backupSource = inferBackupSourceFromFilename(filename);
    if (encryption === "password" || encryption === "key") {
      return { signatureSource: "encrypted" as const, backupSource };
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
    return { signatureSource, backupSource };
  }

  async listFiles(req: { dir?: string } = {}) {
    const backupDir = await this.resolveRequestBackupDir(req.dir);
    const listed = await listLocalBackupFiles({ backupDir });
    const localKeyId = (await this.signingService.loadExistingSigningKey())?.keyId;
    const trustedPublicKeys = await this.signingService.getTrustedPublicKeys();
    const files = [];
    for (const file of listed.files) {
      const filePath = path.join(listed.dir, file.name);
      const info = await this.inspectFileInfo(filePath, file.name, file.encryption, localKeyId, trustedPublicKeys);
      files.push({ ...file, source: info.signatureSource, backupSource: info.backupSource });
    }
    return { ...listed, files };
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

  async previewBackup(req: DbBackupPreviewRequest) {
    const file = await this.getBackupFileIdentity(req);
    const encryption = await detectBackupEncryption(file.filePath);
    if (encryption === "unknown") {
      throw new Error("备份文件格式无效或不是支持的备份归档");
    }
    if (encryption === "password" && !req.password) {
      return {
        needCredential: true,
        encryption: "password" as const,
      };
    }
    if (encryption === "key" && !req.privateKey) {
      return {
        needCredential: true,
        encryption: "key" as const,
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
            logger,
          });
          const manifest = await readBackupZipManifest(backup.path);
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
          const criticalError: any = new Error(
            `${e?.message || e}；自动回滚失败（${rollbackError?.message || rollbackError}），请使用恢复前备份 ${failedBackup.filename} 手动恢复，数据库或上传目录可能处于部分恢复状态`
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

  private async resolveSchedulePassword(setting: DbBackupSetting) {
    if (!setting.schedulePasswordEncrypted) {
      return "";
    }
    try {
      await this.ensureEncryptorReady();
      return this.encryptService.decrypt(setting.schedulePasswordEncrypted);
    } catch (e) {
      logger.error("[db-backup] 定时备份密码解密失败（BACKUP_SCHEDULE_PASSWORD_DECRYPT_FAILED），请检查系统加密密钥是否变化并重新设置定时备份ZIP密码");
      throw new Error("定时备份密码无法解密，请检查系统加密密钥是否变化，并在系统设置-备份与恢复中重新设置定时备份ZIP密码");
    }
  }

  async getBackupSchedule() {
    const setting = await this.getDbBackupSetting();
    const backupKey = setting.scheduleBackupKey || "";
    let backupPasswordInvalid = false;
    // RSA 公钥优先于ZIP密码，配置公钥时不依赖旧密码是否可解密
    if (!backupKey && setting.schedulePasswordEncrypted) {
      try {
        await this.resolveSchedulePassword(setting);
      } catch (e) {
        backupPasswordInvalid = true;
      }
    }
    return {
      cron: setting.scheduleCron || "",
      filePrefix: setting.scheduleFilePrefix || DEFAULT_FILE_PREFIX,
      withUpload: setting.scheduleWithUpload !== false,
      backupKey,
      hasBackupPassword: Boolean(setting.schedulePasswordEncrypted),
      backupPasswordInvalid,
      pgDumpPath: setting.schedulePgDumpPath || "",
      retainDays: Number(setting.scheduleRetainDays || 0),
      maxBackupCount: Number(setting.scheduleMaxBackupCount || 0),
    };
  }

  async saveBackupSchedule(req: DbBackupScheduleRequest) {
    const setting = await this.getDbBackupSetting();
    const cron = this.normalizeScheduleCron(req.cron);
    const filePrefix = normalizeBackupFilePrefix(req.filePrefix);
    const pgDumpPath = String(req.pgDumpPath || "").trim();
    const retainDays = normalizeRetainDays(req.retainDays);
    const maxBackupCount = this.normalizeScheduleMaxBackupCount(req.maxBackupCount);
    const backupKey = req.backupKey === undefined ? setting.scheduleBackupKey || "" : String(req.backupKey || "").trim();
    if (backupKey) {
      loadBackupPublicKey(backupKey);
    }
    let schedulePasswordEncrypted = setting.schedulePasswordEncrypted;
    const newPassword = String(req.backupPassword || "");
    if (req.clearBackupPassword === true) {
      schedulePasswordEncrypted = "";
    } else if (newPassword) {
      await this.ensureEncryptorReady();
      schedulePasswordEncrypted = this.encryptService.encrypt(newPassword);
    }
    setting.scheduleCron = cron;
    setting.scheduleFilePrefix = filePrefix;
    setting.scheduleWithUpload = req.withUpload !== false;
    setting.scheduleBackupKey = backupKey;
    setting.schedulePasswordEncrypted = schedulePasswordEncrypted;
    setting.schedulePgDumpPath = pgDumpPath;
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
    const token = `${filePrefix}_pipeline_`;
    const entries = await fs.promises.readdir(backupDir, { withFileTypes: true });
    const candidates: Array<{ file: string; filePath: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      const isBackupFile = entry.name.endsWith(".dump") || entry.name.endsWith(".zip") || entry.name.endsWith(".zip.enc");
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
    const filePrefix = normalizeBackupFilePrefix(setting.scheduleFilePrefix);
    const retainDays = normalizeRetainDays(setting.scheduleRetainDays);
    const maxBackupCount = this.normalizeScheduleMaxBackupCount(setting.scheduleMaxBackupCount);
    const backupKey = setting.scheduleBackupKey || "";
    const backupPassword = backupKey ? "" : await this.resolveSchedulePassword(setting);
    const result = await runLocalDatabaseBackup({
      config,
      backupDir,
      filePrefix,
      withUpload: setting.scheduleWithUpload !== false,
      backupPassword: backupPassword || undefined,
      backupKey: backupKey || undefined,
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
}
