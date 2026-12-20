import { IsTaskPlugin, pluginGroups, RunStrategy, TaskInput } from "@certd/pipeline";
import fs from "fs";
import path from "path";
import dayjs from "dayjs";
import { AbstractPlusTaskPlugin } from "@certd/plugin-plus";
import { OssClientContext, ossClientFactory, OssClientRemoveByOpts } from "../plugin-lib/oss/index.js";
import { SshAccess, SshClient } from "../plugin-lib/ssh/index.js";
import {
  collectDatabaseSummary,
  createBackupArchive,
  createDatabaseDump,
  DbBackupConfig,
  encryptBackupArchive,
  formatDatabaseBackupSummary,
  getBackupProgramCommit,
  getDbBackupFileKind,
  hashFile,
  verifyBackupRsaKeyPair,
  withTempDir,
} from "../../modules/db/backup/index.js";
import { createRequire } from "node:module";
import crypto from "node:crypto";
const defaultBackupDir = "certd_backup";
const defaultFilePrefix = "Certd_db_backup";
const require = createRequire(import.meta.url);
let cachedCertdVersion: string | undefined;

function getCertdVersion() {
  if (cachedCertdVersion !== undefined) {
    return cachedCertdVersion;
  }
  try {
    cachedCertdVersion = String(require("../../../package.json").version || "unknown");
  } catch (e) {
    cachedCertdVersion = "unknown";
  }
  return cachedCertdVersion;
}

@IsTaskPlugin({
  name: "DBBackupPlugin",
  title: "数据库备份",
  icon: "lucide:database-backup",
  desc: "【仅管理员可用】自动识别当前数据库（SQLite/MySQL/PostgreSQL）并备份，支持ZIP AES-256密码和RSA公钥加密",
  i18n: { "en-US": { title: "Database Backup", desc: "[Administrators only] Automatically detect and back up the current database (SQLite/MySQL/PostgreSQL), with AES-256 ZIP password or RSA public-key encryption." } },
  group: pluginGroups.admin.key,
  showRunStrategy: true,
  default: {
    strategy: {
      runStrategy: RunStrategy.AlwaysRun,
    },
  },
  onlyAdmin: true,
  needPlus: true,
})
export class DBBackupPlugin extends AbstractPlusTaskPlugin {
  @TaskInput({
    title: "备份方式",
    value: "local",
    component: {
      name: "a-select",
      options: [
        { label: "本地复制", value: "local" },
        { label: "oss上传（推荐）", value: "oss" },
        { label: "ssh上传(请使用oss上传方式)", value: "ssh", disabled: true },
      ],
      placeholder: "",
    },
    helper: "支持本地复制、ssh上传",
    required: true,
  })
  backupMode = "local";

  @TaskInput({
    title: "主机登录授权",
    component: {
      name: "access-selector",
      type: "ssh",
    },
    mergeScript: `
      return {
         show:ctx.compute(({form})=>{
          return form.backupMode === 'ssh';
        })
      }
    `,
    required: true,
  })
  sshAccessId!: number;

  @TaskInput({
    title: "OSS类型",
    component: {
      name: "a-select",
      options: [
        { value: "alioss", label: "阿里云OSS" },
        { value: "s3", label: "MinIO/S3" },
        { value: "qiniuoss", label: "七牛云" },
        { value: "tencentcos", label: "腾讯云COS" },
        { value: "ftp", label: "Ftp" },
        { value: "sftp", label: "Sftp" },
        { value: "scp", label: "SCP" },
      ],
    },
    mergeScript: `
      return {
         show:ctx.compute(({form})=>{
          return form.backupMode === 'oss';
        })
      }
    `,
    required: true,
  })
  ossType!: string;

  @TaskInput({
    title: "OSS授权",
    component: {
      name: "access-selector",
    },
    mergeScript: `
      return {
        show:ctx.compute(({form})=>{
          return form.backupMode === 'oss';
        }),
        component:{
          type: ctx.compute(({form})=>{
            return form.ossType;
          }),
        }
      }
    `,
    required: true,
  })
  ossAccessId!: number;

  @TaskInput({
    title: "备份保存目录",
    component: {
      name: "a-input",
      type: "value",
      placeholder: `默认${defaultBackupDir}`,
    },
    helper: `ssh方式默认保存在当前用户的${defaultBackupDir}目录下，本地方式默认保存在data/${defaultBackupDir}目录下，也可以填写绝对路径`,
    required: false,
  })
  backupDir: string = defaultBackupDir;

  @TaskInput({
    title: "备份文件前缀",
    value: defaultFilePrefix,
    component: {
      name: "a-input",
      vModel: "value",
      placeholder: `默认${defaultFilePrefix}`,
    },
    required: false,
  })
  filePrefix: string = defaultFilePrefix;

  @TaskInput({
    title: "附加上传文件",
    value: true,
    component: {
      name: "a-switch",
      vModel: "checked",
      placeholder: `是否备份上传的头像等文件`,
    },
    required: false,
  })
  withUpload = true;

  @TaskInput({
    title: "ZIP密码（AES-256）",
    component: {
      name: "input-password",
      vModel: "value",
      placeholder: "留空则不启用",
    },
    helper: "标准 WinZip AES-256 加密ZIP，输出仍为 .zip，可在 Windows/普通系统使用支持AES-256 ZIP的解压工具（如7-Zip、WinRAR等）直接输入密码解压。注意：WinZip AES-256标准固定使用PBKDF2-SHA1 1000次派生，请使用高熵随机密码（建议16位以上），高敏感备份建议使用RSA公钥加密",
    required: false,
  })
  backupPassword = "";

  @TaskInput({
    title: "RSA公钥加密（仅用于备份文件加密，公钥加密/私钥解密）",
    component: {
      name: "rsa-key-generator",
      vModel: "value",
      placeholder: "粘贴RSA公钥/证书PEM，或填写公钥文件路径，也可点击生成密钥对",
    },
    helper: "该公钥仅用于加密备份文件，不是签名校验密钥；使用RSA公钥（至少2048位）加密数据密钥并以AES-256-GCM认证加密整份ZIP，输出 -encrypt.zip.enc。可点击生成在浏览器本地生成加密密钥对（私钥不发送服务器），也可填自己的公钥并选择性输入私钥校验匹配；服务器只保存公钥，不保存或记录私钥。与ZIP密码同时填写时优先使用RSA公钥加密，RSA加密失败且已填写ZIP密码时自动降级为ZIP密码加密。所有备份都会额外使用Certd实例签名密钥签名，与这里填写的加密公钥无关",
    required: false,
  })
  backupKey = "";

  @TaskInput({
    title: "pg_dump命令路径",
    component: {
      name: "a-input",
      vModel: "value",
      placeholder: "可选，默认自动选择最高版本pg_dump",
    },
    helper: "备份PostgreSQL 18时需安装PostgreSQL 18客户端（postgresql-client-18）。默认自动选择/usr/lib/postgresql下最高版本pg_dump；也可指定路径，例如 /usr/lib/postgresql/18/bin/pg_dump",
    required: false,
  })
  pgDumpPath = "";

  @TaskInput({
    title: "允许跳过MySQL一致性检查",
    value: false,
    component: {
      name: "a-switch",
      vModel: "checked",
    },
    helper: "默认关闭：MySQL备份前必须确认全部业务表为InnoDB，权限不足/客户端缺失/检测到非InnoDB表都会终止备份。仅在管理员明确接受一致性风险时开启，不推荐",
    required: false,
  })
  allowMysqlEngineCheckFailure = false;

  @TaskInput({
    title: "删除过期备份",
    component: {
      name: "a-input-number",
      vModel: "value",
      placeholder: "20",
    },
    helper: "删除多少天前的备份,不填则不删除，windows暂不支持",
    required: false,
  })
  retainDays!: number;

  async onInstance() {}

  async onVerifyKeyPair(data: { publicKey?: string; privateKey?: string; passphrase?: string } = {}) {
    this.checkAdmin();
    const publicKey = String(data?.publicKey || this.backupKey || "").trim();
    const privateKey = String(data?.privateKey || "");
    const passphrase = data?.passphrase ? String(data.passphrase) : undefined;
    if (!publicKey) {
      throw new Error("请先配置或生成RSA公钥");
    }
    if (!privateKey) {
      throw new Error("请输入需要校验的RSA私钥");
    }
    const matched = verifyBackupRsaKeyPair(publicKey, privateKey, passphrase);
    this.logger.info(`RSA公私钥匹配校验${matched ? "通过" : "未通过"}`);
    return { matched };
  }

  async execute(): Promise<void> {
    if (this.backupPassword) {
      this.registerSecret(this.backupPassword);
    }
    this.checkAdmin();

    if (!/^[A-Za-z0-9._-]+$/.test(this.filePrefix || defaultFilePrefix)) {
      throw new Error("备份文件前缀格式无效");
    }
    if (this.retainDays != null && (!Number.isInteger(Number(this.retainDays)) || Number(this.retainDays) < 0)) {
      throw new Error("保留天数必须是非负整数");
    }

    const dbConfig = await this.getDbBackupConfig();
    const serviceGetter = this.ctx?.serviceGetter;
    if (!serviceGetter) {
      throw new Error("数据库备份签名服务不可用");
    }
    const signer = await serviceGetter.get<{ signManifest: (manifest: any) => Promise<any> }>("dbBackupSigner");
    this.logger.info(`开始备份数据库，当前数据库类型：${dbConfig.type}`);
    const dbKind = getDbBackupFileKind(dbConfig.type);
    const certdVersion = getCertdVersion();
    const certdCommit = getBackupProgramCommit();
    const versionLabel = certdVersion && certdVersion !== "unknown" ? `v${certdVersion.replace(/^v/i, "")}` : "vunknown";
    const now = dayjs();
    const dateLabel = now.format("YYYYMMDD");
    const timeLabel = now.format("HHmmss_SSS");
    const rawStepId = String(this.ctx?.step?.id || "").replaceAll(/[^A-Za-z0-9]/g, "");
    const uniqueTag = rawStepId.length >= 8 ? rawStepId.slice(-8) : crypto.randomBytes(4).toString("hex");
    const backupBaseName = `${this.filePrefix}_${dateLabel}_${timeLabel}_${uniqueTag}_${versionLabel}_${dbKind}`;
    const dbTmpFilename = dbConfig.type === "sqlite" ? `${backupBaseName}.sqlite` : `${backupBaseName}.sql`;
    const plainArchiveFilename = `${backupBaseName}.zip`;
    const passwordArchiveFilename = `${backupBaseName}-encrypt.zip`;
    const keyArchiveFilename = `${backupBaseName}-encrypt.zip.enc`;
    const backupPassword = String(this.backupPassword || "");
    const backupKey = String(this.backupKey || "").trim();

    await withTempDir("certd_backup_", async tempDir => {
      const dbTmpPath = path.resolve(tempDir, dbTmpFilename);
      await createDatabaseDump({
        config: dbConfig,
        outputPath: dbTmpPath,
        tempDir,
        logger: this.logger,
        signal: this.ctx?.signal,
        allowMysqlEngineCheckFailure: this.allowMysqlEngineCheckFailure,
        pgDumpPath: this.pgDumpPath || undefined,
      });

      const databaseSummary = await collectDatabaseSummary({
        config: dbConfig,
        dumpPath: dbTmpPath,
        tempDir,
        logger: this.logger,
        signal: this.ctx?.signal,
        pgDumpPath: this.pgDumpPath || undefined,
      });
      this.logger.info(`数据库备份摘要：${formatDatabaseBackupSummary(databaseSummary)}`);

      const buildArchive = async (archivePath: string, zipPassword?: string) => {
        const archive = await createBackupArchive({
          dumpPath: dbTmpPath,
          dumpFilename: dbTmpFilename,
          dbType: dbConfig.type,
          outputZipPath: archivePath,
          uploadDir: path.resolve("data", "upload"),
          withUpload: this.withUpload,
          zipPassword: zipPassword || undefined,
          databaseSummary,
          certdVersion: certdVersion !== "unknown" ? certdVersion : undefined,
          certdCommit,
          backupSource: "pipeline",
          signManifest: manifest => signer.signManifest(manifest),
          logger: this.logger,
        });
        if (zipPassword) {
          this.logger.info("数据库备份ZIP已启用AES-256密码保护");
        }
        this.logger.info(`数据库备份归档完成:${archivePath}，sha256:${archive.zipSha256}`);
        return archive;
      };

      let backupLocalPath: string;
      let backupFilename: string;
      if (backupKey) {
        const plainArchivePath = path.resolve(tempDir, plainArchiveFilename);
        await buildArchive(plainArchivePath);
        const encryptedPath = path.resolve(tempDir, keyArchiveFilename);
        try {
          const encryption = await encryptBackupArchive({
            inputPath: plainArchivePath,
            outputPath: encryptedPath,
            publicKey: backupKey,
            logger: this.logger,
            signal: this.ctx?.signal,
          });
          await fs.promises.rm(plainArchivePath, { force: true });
          backupLocalPath = encryptedPath;
          backupFilename = keyArchiveFilename;
          this.logger.info(`数据库备份文件已使用RSA公钥加密:${encryptedPath}，sha256:${encryption.sha256}`);
          if (backupPassword) {
            this.logger.info("已同时配置ZIP密码和RSA公钥，优先使用RSA公钥加密");
          }
        } catch (e: any) {
          await fs.promises.rm(plainArchivePath, { force: true }).catch(() => undefined);
          await fs.promises.rm(encryptedPath, { force: true }).catch(() => undefined);
          if (this.ctx?.signal?.aborted) {
            throw e;
          }
          if (!backupPassword) {
            throw e;
          }
          this.logger.warn(`数据库备份RSA公钥加密失败，已降级使用ZIP密码加密：${e?.message || e}`);
          const passwordArchivePath = path.resolve(tempDir, passwordArchiveFilename);
          await buildArchive(passwordArchivePath, backupPassword);
          backupLocalPath = passwordArchivePath;
          backupFilename = passwordArchiveFilename;
        }
      } else if (backupPassword) {
        const passwordArchivePath = path.resolve(tempDir, passwordArchiveFilename);
        await buildArchive(passwordArchivePath, backupPassword);
        backupLocalPath = passwordArchivePath;
        backupFilename = passwordArchiveFilename;
      } else {
        const plainArchivePath = path.resolve(tempDir, plainArchiveFilename);
        await buildArchive(plainArchivePath);
        backupLocalPath = plainArchivePath;
        backupFilename = plainArchiveFilename;
      }

      this.logger.info("开始备份，当前备份方式：", this.backupMode);
      const backupDir = this.backupDir || defaultBackupDir;
      const backupFilePath = `${backupDir}/${backupFilename}`;

      if (this.backupMode === "local") {
        await this.localBackup(backupLocalPath, backupDir, backupFilePath);
      } else if (this.backupMode === "ssh") {
        await this.sshBackup(backupLocalPath, backupDir, backupFilePath);
      } else if (this.backupMode === "oss") {
        await this.ossBackup(backupLocalPath, backupDir, backupFilePath);
      } else {
        throw new Error(`不支持的备份方式:${this.backupMode}`);
      }
    });

    this.logger.info("数据库备份完成");
  }

  private async getDbBackupConfig(): Promise<DbBackupConfig> {
    const serviceGetter = this.ctx?.serviceGetter;
    if (!serviceGetter) {
      throw new Error("无法获取当前数据库配置，数据库备份配置服务不可用");
    }
    const config = await serviceGetter.get<DbBackupConfig>("dbBackupConfig");
    if (!config?.type || !config?.database) {
      throw new Error("无法获取当前数据库配置");
    }
    return config;
  }

  private async localBackup(dbPath: string, backupDir: string, backupPath: string) {
    if (!path.isAbsolute(backupPath)) {
      backupPath = path.join("./data/", backupPath);
    }
    const dir = path.dirname(backupPath);
    if (!fs.existsSync(dir)) {
      await fs.promises.mkdir(dir, { recursive: true });
    }
    backupPath = path.resolve(backupPath);
    const tempPath = `${backupPath}.part-${crypto.randomBytes(4).toString("hex")}`;
    try {
      await fs.promises.copyFile(dbPath, tempPath);
      const sourceHash = await hashFile(dbPath);
      const targetHash = await hashFile(tempPath);
      if (sourceHash.size !== targetHash.size || sourceHash.sha256 !== targetHash.sha256) {
        throw new Error("本地备份文件写入后完整性校验失败");
      }
      try {
        await fs.promises.link(tempPath, backupPath);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "EEXIST") {
          throw new Error(`本地备份文件已存在：${backupPath}`);
        }
        if (code === "EPERM" || code === "ENOSYS" || code === "EXDEV" || code === "EACCES") {
          await fs.promises.copyFile(tempPath, backupPath, fs.constants.COPYFILE_EXCL);
        } else {
          throw e;
        }
      }
    } finally {
      await fs.promises.rm(tempPath, { force: true }).catch(() => undefined);
    }
    this.logger.info("备份文件路径：", backupPath);

    if (this.retainDays > 0) {
      // 删除过期备份
      this.logger.info("开始删除过期备份文件");
      const files = fs.readdirSync(dir);
      const now = Date.now();
      let count = 0;
      files.forEach(file => {
        const isBackupFile = file.endsWith(".dump") || file.endsWith(".zip") || file.endsWith(".zip.enc");
        if (!file.startsWith(`${this.filePrefix}_`) || !isBackupFile) {
          return;
        }
        const filePath = path.join(dir, file);
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) {
          return;
        }
        if (now - stat.mtimeMs > this.retainDays * 24 * 60 * 60 * 1000) {
          fs.unlinkSync(filePath as fs.PathLike);
          count++;
          this.logger.info("删除过期备份文件：", filePath);
        }
      });
      this.logger.info("删除过期备份文件数:", count);
    }
  }

  private async sshBackup(dbPath: string, backupDir: string, backupPath: string) {
    const access: SshAccess = await this.getAccess(this.sshAccessId);
    const sshClient = new SshClient(this.logger);
    this.logger.info("备份目录：", backupPath);
    await sshClient.uploadFiles({
      connectConf: access,
      transports: [{ localPath: dbPath, remotePath: backupPath }],
      mkdirs: true,
    });
    this.logger.info("备份文件上传完成");

    if (this.retainDays > 0) {
      // 删除过期备份
      this.logger.info("开始删除过期备份文件");
      const isWin = access.windows;
      let script: string[] = [];
      if (isWin) {
        throw new Error("删除过期文件暂不支持windows系统");
        // script = `forfiles /p ${backupDir} /s /d -${this.retainDays} /c "cmd /c del @path"`;
      } else {
        const quoteShell = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
        const zipPattern = quoteShell(`${this.filePrefix}_*.zip`);
        const encPattern = quoteShell(`${this.filePrefix}_*.zip.enc`);
        script = [`cd -- ${quoteShell(backupDir)}`, "echo 备份目录", "pwd", `find . -type f -mtime +${Number(this.retainDays)} \\( -name ${zipPattern} -o -name ${encPattern} \\) -exec rm -f {} \\;`];
      }

      await sshClient.exec({
        connectConf: access,
        script,
      });
      this.logger.info("删除过期备份文件完成");
    }
  }

  private async ossBackup(dbPath: string, backupDir: string, backupPath: string) {
    if (!this.ossAccessId) {
      throw new Error("未配置ossAccessId");
    }
    const access = await this.getAccess(this.ossAccessId);
    const ossType = this.ossType;

    const ctx: OssClientContext = {
      logger: this.logger,
      utils: this.ctx.utils,
      accessService: this.accessService,
    };

    this.logger.info(`开始备份文件到:${ossType}`);
    const client = await ossClientFactory.createOssClientByType(ossType, {
      access,
      ctx,
    });

    await client.upload(backupPath, dbPath);

    if (this.retainDays > 0) {
      // 删除过期备份
      this.logger.info("开始删除过期备份文件");
      const removeByOpts: OssClientRemoveByOpts = {
        dir: backupDir,
        beforeDays: this.retainDays,
      };
      await client.removeBy(removeByOpts);
      this.logger.info("删除过期备份文件完成");
    } else {
      this.logger.info("已禁止删除过期文件");
    }
  }
}

new DBBackupPlugin();
