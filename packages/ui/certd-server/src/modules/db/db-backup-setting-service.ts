import fs from "node:fs";
import path from "node:path";
import { Config, Inject, Provide, Scope, ScopeEnum } from "@midwayjs/core";
import { logger } from "@certd/basic";
import { DbAdapter } from "./index.js";
import {
  DEFAULT_BACKUP_DIR,
  DbBackupSigningService,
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
  acceptSignatureRisk?: boolean;
};

@Provide()
@Scope(ScopeEnum.Request, { allowDowngrade: true })
export class DbBackupSettingService {
  @Inject()
  dbAdapter: DbAdapter;

  @Inject()
  signingService: DbBackupSigningService;

  @Config("staticFile")
  staticFileConfig: any;

  dataDir = path.resolve("data");

  getDbBackupConfig() {
    return this.dbAdapter.getBackupConfig();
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

  async listFiles(req: { dir?: string } = {}) {
    const backupDir = await this.validateBackupDir(req.dir);
    return await listLocalBackupFiles({ backupDir });
  }

  async runBackup(req: DbBackupRunRequest) {
    const config = this.getDbBackupConfig();
    const backupDir = await this.validateBackupDir(req.dir || DEFAULT_BACKUP_DIR);
    return await runLocalDatabaseBackup({
      config,
      backupDir,
      filePrefix: req.filePrefix,
      withUpload: req.withUpload,
      backupPassword: req.backupPassword,
      backupKey: req.backupKey,
      retainDays: req.retainDays,
      pgDumpPath: req.pgDumpPath,
      allowMysqlEngineCheckFailure: req.allowMysqlEngineCheckFailure,
      backupSource: "manual",
      signManifest: manifest => this.signingService.signManifest(manifest),
      logger,
    });
  }

  async previewBackup(req: DbBackupPreviewRequest) {
    const config = this.getDbBackupConfig();
    const backupDir = await this.validateBackupDir(req.dir);
    const file = await resolveBackupFile(backupDir, req.filename);
    const fallbackPassword = (await readPrerestoreBackupPassword(this.dataDir)) || undefined;
    const trustedSigningPublicKeys = await this.signingService.getTrustedPublicKeys();
    return await previewBackupArchive({
      filePath: file.filePath,
      filename: file.filename,
      password: req.password,
      fallbackPassword,
      privateKey: req.privateKey,
      privateKeyPassphrase: req.privateKeyPassphrase,
      currentDbType: config.type,
      trustedSigningPublicKeys,
      logger,
    });
  }

  async restoreBackup(req: DbBackupRestoreRequest) {
    const config = this.getDbBackupConfig();
    const backupDir = await this.validateBackupDir(req.dir);
    const file = await resolveBackupFile(backupDir, req.filename);
    const fallbackPassword = (await readPrerestoreBackupPassword(this.dataDir)) || undefined;
    const trustedSigningPublicKeys = await this.signingService.getTrustedPublicKeys();
    let preRestoreBackup: { filename: string; path: string; encryption: string } | null = null;
    let preRestorePassword: string | null = null;
    let result: Awaited<ReturnType<typeof restoreDatabaseFromBackup>>;
    try {
      result = await restoreDatabaseFromBackup({
        filePath: file.filePath,
        config,
        password: req.password,
        fallbackPassword,
        privateKey: req.privateKey,
        privateKeyPassphrase: req.privateKeyPassphrase,
        pgDumpPath: req.pgDumpPath,
        overwriteUploads: req.overwriteUploads === true,
        dataDir: this.dataDir,
        trustedSigningPublicKeys,
        acceptSignatureRisk: req.acceptSignatureRisk === true,
        beforeRestore: async () => {
          const prerestorePassword = await getPrerestoreBackupPassword(this.dataDir);
          if (!prerestorePassword) {
            throw new Error("恢复前自动备份随机密码不可用，已取消恢复");
          }
          logger.info(`[db-backup] 恢复前自动备份使用内部随机密码（保存在数据目录 .db-backup-prerestore-password，权限0600）`);
          const backup = await runLocalDatabaseBackup({
            config,
            backupDir,
            filePrefix: "Certd_db_backup_prerestore",
            withUpload: true,
            uploadDir: path.join(this.dataDir, "upload"),
            backupPassword: prerestorePassword,
            retainDays: 0,
            backupSource: "prerestore",
            signManifest: manifest => this.signingService.signManifest(manifest),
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
          preRestorePassword = prerestorePassword;
          logger.info(`[db-backup] 恢复前自动加密备份完成：${backup.path}`);
        },
        logger,
      });
    } catch (e: any) {
      if (preRestoreBackup && preRestorePassword) {
        logger.warn(`[db-backup] 数据库恢复失败，开始使用恢复前自动备份回滚：${preRestoreBackup.filename}`);
        try {
          await restoreDatabaseFromBackup({
            filePath: preRestoreBackup.path,
            config,
            fallbackPassword: preRestorePassword,
            overwriteUploads: req.overwriteUploads === true,
            dataDir: this.dataDir,
            trustedSigningPublicKeys,
            logger,
          });
          logger.info(`[db-backup] 已从恢复前自动备份回滚：${preRestoreBackup.filename}`);
        } catch (rollbackError: any) {
          logger.error(`[db-backup] 恢复前自动备份回滚失败，请手动使用 ${preRestoreBackup.filename} 恢复：${rollbackError?.message || rollbackError}`);
          throw new Error(`${e?.message || e}；自动回滚失败，请使用恢复前备份 ${preRestoreBackup.filename} 手动恢复`);
        }
      }
      throw e;
    }
    return {
      ...result,
      preRestoreBackup,
    };
  }

  async getSigningKeys() {
    return await this.signingService.listSigningKeys();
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
    const matched = verifyBackupRsaKeyPair(publicKey, privateKey, req?.passphrase ? String(req.passphrase) : undefined);
    return { matched };
  }
}
