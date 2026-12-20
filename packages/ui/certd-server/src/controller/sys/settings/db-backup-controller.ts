import { ALL, Body, Controller, Inject, Post, Provide } from "@midwayjs/core";
import { BaseController, PermissionException } from "@certd/lib-server";
import { securityCache } from "@certd/basic";
import { DbBackupSettingService } from "../../../modules/db/db-backup-setting-service.js";
import { AuditType } from "../../../modules/sys/enterprise/service/audit-constants.js";

@Provide()
@Controller("/api/sys/settings/db-backup")
export class SysDbBackupController extends BaseController {
  @Inject()
  service: DbBackupSettingService;

  getAuditType(): string {
    return AuditType.settings.value;
  }

  private assertRestoreStepUp(verifyToken: string | undefined, action: string) {
    if (!verifyToken) {
      throw new PermissionException(`为保障安全，${action}前请重新完成 2FA 或 Passkey 验证，并在验证后 10 秒内提交操作`);
    }
    // 原子 take：并发请求只有一个能取得令牌，避免一次性令牌被并发重放
    const tokenUserId = securityCache.take(`secret_access_2fa:${verifyToken}`);
    const issuedAt = securityCache.take(`secret_access_2fa_ts:${verifyToken}`);
    const fresh = typeof issuedAt === "number" && Date.now() - issuedAt <= 10 * 1000;
    if (tokenUserId !== this.getUserId() || !fresh) {
      throw new PermissionException(`为保障安全，${action}前请重新完成 2FA 或 Passkey 验证，并在验证后 10 秒内提交操作`);
    }
  }

  @Post("/list", { description: "sys:settings:view", summary: "查询数据库备份文件列表" })
  async list(@Body(ALL) body: any) {
    return this.ok(await this.service.listFiles({ dir: body?.dir }));
  }

  @Post("/run", { description: "sys:settings:edit", summary: "手动执行数据库备份" })
  async run(@Body(ALL) body: any) {
    const res = await this.service.runBackup({
      dir: body?.dir,
      filePrefix: body?.filePrefix,
      withUpload: body?.withUpload,
      backupPassword: body?.backupPassword,
      backupKey: body?.backupKey,
      retainDays: body?.retainDays,
      pgDumpPath: body?.pgDumpPath,
      allowMysqlEngineCheckFailure: body?.allowMysqlEngineCheckFailure === true,
    });
    await this.auditLog({ content: `手动执行数据库备份：${res.filename}` });
    return this.ok(res);
  }

  @Post("/preview", { description: "sys:settings:view", summary: "预览数据库备份内容" })
  async preview(@Body(ALL) body: any) {
    return this.ok(
      await this.service.previewBackup({
        dir: body?.dir,
        filename: body?.filename,
        password: body?.password,
        privateKey: body?.privateKey,
        privateKeyPassphrase: body?.privateKeyPassphrase,
      })
    );
  }

  @Post("/restore", { description: "sys:settings:edit", summary: "恢复数据库备份" })
  async restore(@Body(ALL) body: any) {
    this.assertRestoreStepUp(body?.verifyToken, "恢复数据库备份");
    const res = await this.service.restoreBackup({
      dir: body?.dir,
      filename: body?.filename,
      password: body?.password,
      privateKey: body?.privateKey,
      privateKeyPassphrase: body?.privateKeyPassphrase,
      pgDumpPath: body?.pgDumpPath,
      overwriteUploads: body?.overwriteUploads === true,
    });
    const preRestoreFilename = res.preRestoreBackup?.filename;
    await this.auditLog({
      content: `从备份恢复数据库：${body?.filename}（类型:${res.manifest.database_type}，加密:${res.encryption}${preRestoreFilename ? `，恢复前自动备份:${preRestoreFilename}` : ""}）`,
    });
    const uploads = res.uploads;
    let uploadMessage = "";
    if (uploads) {
      if (uploads.mode === "overwrite") {
        uploadMessage = `上传文件已覆盖恢复到 ${uploads.dir}（${uploads.fileCount}个文件）。`;
      } else {
        uploadMessage = `上传文件已解压到 ${uploads.dir}（${uploads.fileCount}个文件），请手动复制覆盖需要的文件。`;
      }
    }
    let message = "数据库已恢复，请重启Certd服务以确保数据库连接和缓存生效。";
    if (preRestoreFilename) {
      message = `数据库已恢复；恢复前已自动生成加密备份：${preRestoreFilename}。请重启Certd服务以确保数据库连接和缓存生效。`;
    }
    message += uploadMessage;
    return this.ok({
      filename: body?.filename,
      databaseType: res.manifest.database_type,
      encryption: res.encryption,
      preRestoreBackupFilename: preRestoreFilename,
      uploads,
      message,
    });
  }

  @Post("/verifyKeyPair", { description: "sys:settings:edit", summary: "校验RSA公私钥匹配" })
  async verifyKeyPair(@Body(ALL) body: any) {
    return this.ok(
      this.service.verifyKeyPair({
        publicKey: body?.publicKey,
        privateKey: body?.privateKey,
        passphrase: body?.passphrase,
      })
    );
  }
}
