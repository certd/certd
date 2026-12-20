import fs from "node:fs";
import path from "node:path";
import { Config, Inject, Provide, Scope, ScopeEnum } from "@midwayjs/core";
import { logger } from "@certd/basic";
import { DbAdapter } from "./index.js";
import {
  DEFAULT_BACKUP_DIR,
  DEFAULT_FILE_PREFIX,
  DbBackupSigningService,
  detectLocalBackupEncryption,
  detectPgDumpAvailable,
  inferBackupSourceFromFilename,
  listLocalBackupFiles,
  previewBackupArchive,
  readBackupZipManifest,
  resolveBackupFile,
  restoreDatabaseFromBackup,
  runLocalDatabaseBackup,
  verifyBackupManifestSignature,
  verifyBackupRsaKeyPair,
} from "./backup/index.js";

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
    const backupDir = await this.validateBackupDir(req.dir);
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
    const backupDir = await this.validateBackupDir(req.dir);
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
    const backupDir = await this.validateBackupDir(req.dir);
    const file = await resolveBackupFile(backupDir, req.filename);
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
    const backupDir = await this.validateBackupDir(req.dir || DEFAULT_BACKUP_DIR);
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
    const backupDir = await this.validateBackupDir(req.dir);
    const file = await resolveBackupFile(backupDir, req.filename);
    const trustedSigningPublicKeys = await this.signingService.getTrustedPublicKeys();
    const internalSigningKey = await this.signingService.loadExistingSigningKey();
    const preview = await previewBackupArchive({
      filePath: file.filePath,
      filename: file.filename,
      password: req.password,
      privateKey: req.privateKey,
      privateKeyPassphrase: req.privateKeyPassphrase,
      fallbackPrivateKey: internalSigningKey?.privateKeyPem,
      currentDbType: config.type,
      trustedSigningPublicKeys,
      logger,
    });
    if (preview.needCredential || !("signature" in preview)) {
      return preview;
    }
    return {
      ...preview,
      signatureSource: this.getSignatureSource(preview.signature, internalSigningKey?.keyId),
    };
  }

  async restoreBackup(req: DbBackupRestoreRequest) {
    const config = this.getDbBackupConfig();
    const backupDir = await this.validateBackupDir(req.dir);
    const file = await resolveBackupFile(backupDir, req.filename);
    // 恢复前自动备份使用实例签名密钥对加密，首次使用时生成，已存在则复用
    const existingSigningKey = await this.signingService.loadExistingSigningKey();
    const trustedSigningPublicKeys = await this.signingService.getTrustedPublicKeys();
    let rollbackTrustedSigningPublicKeys = trustedSigningPublicKeys;
    let preRestoreBackup: { filename: string; path: string; encryption: string } | null = null;
    let preRestorePrivateKey: string | null = null;
    let result: Awaited<ReturnType<typeof restoreDatabaseFromBackup>>;
    try {
      result = await restoreDatabaseFromBackup({
        filePath: file.filePath,
        config,
        password: req.password,
        privateKey: req.privateKey,
        privateKeyPassphrase: req.privateKeyPassphrase,
        fallbackPrivateKey: existingSigningKey?.privateKeyPem,
        pgDumpPath: req.pgDumpPath,
        overwriteUploads: req.overwriteUploads === true,
        dataDir: this.dataDir,
        trustedSigningPublicKeys,
        beforeRestore: async () => {
          logger.info("[db-backup] 恢复前自动备份使用实例签名密钥对的RSA公钥加密");
          const signingKey = await this.signingService.ensureSigningKey();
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
          if (backup.encryption !== "key" || !backup.filename.endsWith("-encrypt.zip.enc")) {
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
      if (preRestoreBackup && preRestorePrivateKey) {
        logger.warn(`[db-backup] 数据库恢复失败，开始使用恢复前自动备份回滚：${preRestoreBackup.filename}`);
        try {
          await restoreDatabaseFromBackup({
            filePath: preRestoreBackup.path,
            config,
            privateKey: preRestorePrivateKey,
            overwriteUploads: req.overwriteUploads === true,
            dataDir: this.dataDir,
            trustedSigningPublicKeys: rollbackTrustedSigningPublicKeys,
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

  async recordEncryptionPublicKey(req: { publicKey?: string; remark?: string }) {
    const recordedKey = await this.signingService.recordEncryptionPublicKey(req);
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
    const matched = verifyBackupRsaKeyPair(publicKey, privateKey, req?.passphrase ? String(req.passphrase) : undefined);
    return { matched };
  }
}
