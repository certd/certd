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

  private assertStepUp(verifyToken: string | undefined, action: string) {
    if (!verifyToken) {
      throw new PermissionException(`为保障安全，${action}前请重新完成 2FA 或 Passkey 验证，并在验证后 10 秒内提交操作`);
    }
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

  @Post("/dir/get", { description: "sys:settings:view", summary: "查询当前数据库备份目录配置" })
  async getDir() {
    return this.ok(await this.service.getBackupDir());
  }

  @Post("/dir/save", { description: "sys:settings:edit", summary: "保存数据库备份目录配置" })
  async saveDir(@Body(ALL) body: any) {
    this.assertStepUp(body?.verifyToken, "修改数据库备份目录");
    const res = await this.service.saveBackupDir(body?.dir);
    await this.auditLog({ content: `修改数据库备份目录：${res.dir}` });
    return this.ok(res);
  }

  @Post("/info", { description: "sys:settings:view", summary: "查询当前数据库备份配置信息" })
  async info() {
    return this.ok(await this.service.getBackupInfo());
  }

  @Post("/run", { description: "sys:settings:edit", summary: "手动执行数据库备份" })
  async run(@Body(ALL) body: any) {
    const res = await this.service.runBackup({
      dir: body?.dir,
      filePrefix: body?.filePrefix,
      withUpload: body?.withUpload,
      pgDumpPath: body?.pgDumpPath,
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
      })
    );
  }

  @Post("/restore", { description: "sys:settings:edit", summary: "恢复数据库备份" })
  async restore(@Body(ALL) body: any) {
    this.assertStepUp(body?.verifyToken, "恢复数据库备份");
    const res = await this.service.restoreBackup({
      dir: body?.dir,
      filename: body?.filename,
      pgDumpPath: body?.pgDumpPath,
      overwriteUploads: body?.overwriteUploads === true,
      acceptInstanceMismatchRisk: body?.acceptInstanceMismatchRisk === true,
    });
    const preRestoreFilename = res.preRestoreBackup?.filename;
    const instanceStatus = res.instanceCheck?.status || "unknown";
    await this.auditLog({
      content: `从备份恢复数据库：${body?.filename}（类型:${res.manifest.database_type}，签名:${res.signature?.status || "unknown"}，实例身份:${instanceStatus}，实例风险确认:${body?.acceptInstanceMismatchRisk === true ? "已确认" : "未确认"}${preRestoreFilename ? `，恢复前自动备份:${preRestoreFilename}` : ""}）`,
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
      message = `数据库已恢复；恢复前已自动生成备份：${preRestoreFilename}。请重启Certd服务以确保数据库连接和缓存生效。`;
      if (res.preRestoreBackup?.recoverableAfterRestore === false) {
        message = `数据库已恢复；恢复前已自动生成备份：${preRestoreFilename}，但备份实例身份与当前实例不一致（${instanceStatus}），当前实例原有的系统加密密钥和签名密钥可能已被源实例数据库覆盖。如未来需要回退，请使用原实例密钥材料，并导入原实例签名公钥后手动恢复恢复前备份。`;
      }
    }
    if (res.runtimeReloadWarning) {
      message += res.runtimeReloadWarning;
    }
    message += uploadMessage;
    return this.ok({
      filename: body?.filename,
      databaseType: res.manifest.database_type,
      instanceCheck: res.instanceCheck,
      preRestoreBackupFilename: preRestoreFilename,
      preRestoreBackup: res.preRestoreBackup,
      preRestoreBackupRecoverable: res.preRestoreBackup?.recoverableAfterRestore ?? true,
      preRestoreBackupWarning: res.preRestoreBackup?.warning,
      runtimeReloadWarning: res.runtimeReloadWarning,
      uploads,
      message,
    });
  }

  @Post("/delete", { description: "sys:settings:edit", summary: "删除数据库备份文件" })
  async delete(@Body(ALL) body: any) {
    this.assertStepUp(body?.verifyToken, "删除数据库备份文件");
    const res = await this.service.deleteBackupFile({ dir: body?.dir, filename: body?.filename });
    await this.auditLog({ content: `删除数据库备份文件：${res.filename}` });
    return this.ok(res);
  }

  @Post("/schedule/get", { description: "sys:settings:view", summary: "查询定时数据库备份设置" })
  async getSchedule() {
    return this.ok(await this.service.getBackupSchedule());
  }

  @Post("/schedule/save", { description: "sys:settings:edit", summary: "保存定时数据库备份设置" })
  async saveSchedule(@Body(ALL) body: any) {
    this.assertStepUp(body?.verifyToken, "修改定时数据库备份设置");
    const res = await this.service.saveBackupSchedule({
      cron: body?.cron,
      filePrefix: body?.filePrefix,
      withUpload: body?.withUpload,
      pgDumpPath: body?.pgDumpPath,
      retainDays: body?.retainDays,
      maxBackupCount: body?.maxBackupCount,
    });
    await this.auditLog({ content: `修改定时数据库备份设置（cron:${res.cron || "关闭"}）` });
    return this.ok(res);
  }

  @Post("/signingKey/get", { description: "sys:settings:view", summary: "查询数据库备份签名公钥" })
  async getSigningKeys() {
    return this.ok(await this.service.getSigningKeys());
  }

  @Post("/signingKey/import", { description: "sys:settings:edit", summary: "导入数据库备份签名信任公钥" })
  async importSigningKey(@Body(ALL) body: any) {
    this.assertStepUp(body?.verifyToken, "导入数据库备份签名信任公钥");
    const res = await this.service.importTrustedSigningKey({ publicKey: body?.publicKey, remark: body?.remark });
    await this.auditLog({ content: `导入数据库备份签名信任公钥（指纹:${res.importedKey?.keyId || ""}）` });
    return this.ok(res);
  }

  @Post("/signingKey/update", { description: "sys:settings:edit", summary: "修改数据库备份签名信任公钥备注" })
  async updateSigningKey(@Body(ALL) body: any) {
    this.assertStepUp(body?.verifyToken, "修改数据库备份签名信任公钥备注");
    const res = await this.service.updateTrustedSigningKeyRemark({ keyId: body?.keyId, remark: body?.remark });
    await this.auditLog({ content: `修改数据库备份签名信任公钥备注（指纹:${body?.keyId || ""}）` });
    return this.ok(res);
  }

  @Post("/signingKey/delete", { description: "sys:settings:edit", summary: "删除数据库备份签名信任公钥" })
  async deleteSigningKey(@Body(ALL) body: any) {
    this.assertStepUp(body?.verifyToken, "删除数据库备份签名信任公钥");
    const res = await this.service.deleteTrustedSigningKey({ keyId: body?.keyId });
    await this.auditLog({ content: `删除数据库备份签名信任公钥（指纹:${body?.keyId || ""}）` });
    return this.ok(res);
  }
}
