import fs from "node:fs";
import path from "node:path";
import { Inject, Provide, Scope, ScopeEnum } from "@midwayjs/core";
import { logger } from "@certd/basic";
import { DbAdapter } from "./index.js";
import {
  DEFAULT_BACKUP_DIR,
  getPrerestoreBackupPassword,
  inspectBackupZipEncryption,
  listLocalBackupFiles,
  previewBackupArchive,
  readPrerestoreBackupPassword,
  resolveBackupFile,
  restoreDatabaseFromBackup,
  runLocalDatabaseBackup,
  verifyBackupRsaKeyPair,
} from "./backup/index.js";

export type DbBackupRunRequest = {
  dir?: string;
  filePrefix?: string;
  withUpload?: boolean;
  backupPassword?: string;
  backupKey?: string;
  retainDays?: number;
  pgDumpPath?: string;
  allowMysqlEngineCheckFailure?: boolean;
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
};

@Provide()
@Scope(ScopeEnum.Request, { allowDowngrade: true })
export class DbBackupSettingService {
  @Inject()
  dbAdapter: DbAdapter;

  dataDir = path.resolve("data");

  getDbBackupConfig() {
    return this.dbAdapter.getBackupConfig();
  }

  async listFiles(req: { dir?: string } = {}) {
    return await listLocalBackupFiles({ backupDir: req.dir });
  }

  async runBackup(req: DbBackupRunRequest) {
    const config = this.getDbBackupConfig();
    return await runLocalDatabaseBackup({
      config,
      backupDir: req.dir || DEFAULT_BACKUP_DIR,
      filePrefix: req.filePrefix,
      withUpload: req.withUpload,
      backupPassword: req.backupPassword,
      backupKey: req.backupKey,
      retainDays: req.retainDays,
      pgDumpPath: req.pgDumpPath,
      allowMysqlEngineCheckFailure: req.allowMysqlEngineCheckFailure,
      backupSource: "manual",
      logger,
    });
  }

  async previewBackup(req: DbBackupPreviewRequest) {
    const config = this.getDbBackupConfig();
    const file = await resolveBackupFile(req.dir, req.filename);
    const fallbackPassword = (await readPrerestoreBackupPassword(this.dataDir)) || undefined;
    return await previewBackupArchive({
      filePath: file.filePath,
      filename: file.filename,
      password: req.password,
      fallbackPassword,
      privateKey: req.privateKey,
      privateKeyPassphrase: req.privateKeyPassphrase,
      currentDbType: config.type,
      logger,
    });
  }

  async restoreBackup(req: DbBackupRestoreRequest) {
    const config = this.getDbBackupConfig();
    const file = await resolveBackupFile(req.dir, req.filename);
    const fallbackPassword = (await readPrerestoreBackupPassword(this.dataDir)) || undefined;
    let preRestoreBackup: { filename: string; path: string; encryption: string } | null = null;
    const result = await restoreDatabaseFromBackup({
      filePath: file.filePath,
      config,
      password: req.password,
      fallbackPassword,
      privateKey: req.privateKey,
      privateKeyPassphrase: req.privateKeyPassphrase,
      pgDumpPath: req.pgDumpPath,
      overwriteUploads: req.overwriteUploads === true,
      dataDir: this.dataDir,
      beforeRestore: async () => {
        const prerestorePassword = await getPrerestoreBackupPassword(this.dataDir);
        if (!prerestorePassword) {
          throw new Error("恢复前自动备份随机密码不可用，已取消恢复");
        }
        const backupDir = req.dir || DEFAULT_BACKUP_DIR;
        logger.info(`[db-backup] 恢复前自动备份使用内部随机密码（保存在数据目录 .db-backup-prerestore-password，权限0600）`);
        const backup = await runLocalDatabaseBackup({
          config,
          backupDir,
          filePrefix: "Certd_db_backup_prerestore",
          withUpload: false,
          backupPassword: prerestorePassword,
          retainDays: 0,
          backupSource: "prerestore",
          logger,
        });
        const zipEncryption = await inspectBackupZipEncryption(backup.path).catch(() => null);
        if (backup.encryption !== "password" || !backup.filename.endsWith("-encrypt.zip") || zipEncryption !== "password") {
          await fs.promises.rm(backup.path, { force: true }).catch(() => undefined);
          throw new Error("恢复前自动备份未按要求加密，已取消恢复");
        }
        preRestoreBackup = {
          filename: backup.filename,
          path: backup.path,
          encryption: backup.encryption,
        };
        logger.info(`[db-backup] 恢复前自动加密备份完成：${backup.path}`);
      },
      logger,
    });
    return {
      ...result,
      preRestoreBackup,
    };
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
    const matched = verifyBackupRsaKeyPair(publicKey, privateKey, req?.passphrase ? String(req.passphrase) : undefined);
    return { matched };
  }
}
