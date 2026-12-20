import { Inject, Provide, Scope, ScopeEnum } from "@midwayjs/core";
import { logger } from "@certd/basic";
import { DbAdapter } from "./index.js";
import {
  DEFAULT_BACKUP_DIR,
  listLocalBackupFiles,
  previewBackupArchive,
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
};

@Provide()
@Scope(ScopeEnum.Request, { allowDowngrade: true })
export class DbBackupSettingService {
  @Inject()
  dbAdapter: DbAdapter;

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
    return await previewBackupArchive({
      filePath: file.filePath,
      password: req.password,
      privateKey: req.privateKey,
      privateKeyPassphrase: req.privateKeyPassphrase,
      currentDbType: config.type,
      logger,
    });
  }

  async restoreBackup(req: DbBackupRestoreRequest) {
    const config = this.getDbBackupConfig();
    const file = await resolveBackupFile(req.dir, req.filename);
    return await restoreDatabaseFromBackup({
      filePath: file.filePath,
      config,
      password: req.password,
      privateKey: req.privateKey,
      privateKeyPassphrase: req.privateKeyPassphrase,
      pgDumpPath: req.pgDumpPath,
      logger,
    });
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
