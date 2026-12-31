import crypto from "node:crypto";
import fs from "node:fs";
import { ALL, Body, Controller, Get, Inject, Post, Provide, Query } from "@midwayjs/core";
import { BaseController, PermissionException } from "@certd/lib-server";
import { securityCache } from "@certd/basic";
import { DbBackupSettingService } from "../../../modules/db/db-backup-setting-service.js";
import { AuditType } from "../../../modules/sys/enterprise/service/audit-constants.js";

const PREVIEW_FAILURE_LIMIT = 5;
const PREVIEW_FAILURE_TTL_MS = 10 * 60 * 1000;

@Provide()
@Controller("/api/sys/settings/db-backup")
export class SysDbBackupController extends BaseController {
  @Inject()
  service: DbBackupSettingService;

  getAuditType(): string {
    return AuditType.settings.value;
  }

  private clearSensitiveBody(body: any) {
    if (!body || typeof body !== "object") {
      return;
    }
    delete body.password;
    delete body.privateKey;
    delete body.privateKeyPassphrase;
    delete body.backupPassword;
  }

  private getPreviewFailureKeys(filePath: string) {
    const userId = this.getUserId();
    const fileId = crypto.createHash("sha256").update(filePath).digest("hex");
    return {
      userKey: `db-backup:preview-fail:user:${userId}`,
      fileKey: `db-backup:preview-fail:file:${userId}:${fileId}`,
    };
  }

  private assertPreviewRateLimit(keys: { userKey: string; fileKey: string }) {
    const userFailures = Number(securityCache.get(keys.userKey) || 0);
    const fileFailures = Number(securityCache.get(keys.fileKey) || 0);
    if (userFailures >= PREVIEW_FAILURE_LIMIT || fileFailures >= PREVIEW_FAILURE_LIMIT) {
      throw new PermissionException("预览解密尝试过于频繁，请稍后再试");
    }
  }

  private isPreviewCredentialError(error: any) {
    const message = String(error?.message || "");
    return /密码错误|认证|解密失败|私钥格式无效|口令错误|私钥不匹配/.test(message);
  }

  private async recordPreviewFailure(body: any, keys: { userKey: string; fileKey: string }) {
    securityCache.increment(keys.userKey, { ttl: PREVIEW_FAILURE_TTL_MS });
    const fileFailures = securityCache.increment(keys.fileKey, { ttl: PREVIEW_FAILURE_TTL_MS });
    await this.auditLog({
      content: `预览数据库备份解密失败：${String(body?.filename || "")}（同一备份连续失败:${fileFailures}）`,
    });
  }

  private clearPreviewFileFailure(keys: { userKey: string; fileKey: string }) {
    // 仅允许成功预览同一规范化文件后清除该文件计数，不能重置用户全局计数
    securityCache.delete(keys.fileKey);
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

  @Get("/download", { description: "sys:settings:view", summary: "下载数据库备份文件" })
  async download(@Query("dir") dir: string, @Query("filename") filename: string) {
    const file = await this.service.getBackupFileForDownload({ dir, filename });
    this.ctx.attachment(file.filename);
    this.ctx.set("Content-Type", "application/octet-stream");
    await this.auditLog({ content: `下载数据库备份文件：${file.filename}` });
    return fs.createReadStream(file.filePath);
  }

  @Post("/import", { description: "sys:settings:edit", summary: "导入数据库备份文件" })
  async importBackup(@Query("filename") filename: string) {
    this.assertStepUp(this.ctx.get("x-verify-token"), "导入数据库备份文件");
    const res = await this.service.importBackupFile({
      filename,
      source: this.ctx.req,
    });
    await this.auditLog({ content: `导入数据库备份文件：${res.filename}` });
    return this.ok(res);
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
    let runReq: any;
    try {
      runReq = {
        dir: body?.dir,
        filePrefix: body?.filePrefix,
        withUpload: body?.withUpload,
        pgDumpPath: body?.pgDumpPath,
      };
      if (body?.backupPassword !== undefined) {
        runReq.backupPassword = body.backupPassword;
      }
      if (body?.backupKey !== undefined) {
        runReq.backupKey = body.backupKey;
      }
      const res = await this.service.startBackup(runReq);
      await this.auditLog({ content: `已提交手动数据库备份任务：${res.taskId}` });
      return this.ok(res);
    } finally {
      this.clearSensitiveBody(body);
      this.clearSensitiveBody(runReq);
    }
  }

  @Post("/preview", { description: "sys:settings:view", summary: "预览数据库备份内容" })
  async preview(@Body(ALL) body: any) {
    let previewReq: any;
    let failureKeys: { userKey: string; fileKey: string } | null = null;
    try {
      previewReq = {
        dir: body?.dir,
        filename: body?.filename,
      };
      if (body?.password !== undefined) {
        previewReq.password = body.password;
      }
      if (body?.privateKey !== undefined) {
        previewReq.privateKey = body.privateKey;
      }
      if (body?.privateKeyPassphrase !== undefined) {
        previewReq.privateKeyPassphrase = body.privateKeyPassphrase;
      }
      const identity = await this.service.getBackupFileIdentity({
        dir: previewReq.dir,
        filename: previewReq.filename,
      });
      failureKeys = this.getPreviewFailureKeys(identity.filePath);
      this.assertPreviewRateLimit(failureKeys);
      try {
        const res = await this.service.previewBackup(previewReq);
        this.clearPreviewFileFailure(failureKeys);
        return this.ok(res);
      } catch (e) {
        if (this.isPreviewCredentialError(e)) {
          await this.recordPreviewFailure(body, failureKeys);
        }
        throw e;
      }
    } finally {
      this.clearSensitiveBody(body);
      this.clearSensitiveBody(previewReq);
    }
  }

  @Post("/restore", { description: "sys:settings:edit", summary: "恢复数据库备份" })
  async restore(@Body(ALL) body: any) {
    let restoreReq: any;
    try {
      this.assertStepUp(body?.verifyToken, "恢复数据库备份");
      restoreReq = {
        dir: body?.dir,
        filename: body?.filename,
        pgDumpPath: body?.pgDumpPath,
        overwriteUploads: body?.overwriteUploads === true,
        acceptInstanceMismatchRisk: body?.acceptInstanceMismatchRisk === true,
        acceptUnknownSignerRisk: body?.acceptUnknownSignerRisk === true,
      };
      if (body?.password !== undefined) {
        restoreReq.password = body.password;
      }
      if (body?.privateKey !== undefined) {
        restoreReq.privateKey = body.privateKey;
      }
      if (body?.privateKeyPassphrase !== undefined) {
        restoreReq.privateKeyPassphrase = body.privateKeyPassphrase;
      }
      const res = await this.service.restoreBackup(restoreReq);
    const preRestoreFilename = res.preRestoreBackup?.filename;
    const instanceStatus = res.instanceCheck?.status || "unknown";
    await this.auditLog({
      content: `从备份恢复数据库：${body?.filename}（类型:${res.manifest.database_type}，加密:${res.encryption || "none"}，签名:${res.signature?.status || "unknown"}，实例身份:${instanceStatus}，实例风险确认:${body?.acceptInstanceMismatchRisk === true ? "已确认" : "未确认"}，未知来源风险确认:${body?.acceptUnknownSignerRisk === true ? "已确认" : "未确认"}${preRestoreFilename ? `，恢复前自动备份:${preRestoreFilename}` : ""}）`,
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
    const credentialReleaseTip = body?.privateKey || body?.password ? "，同时减少本次请求中用于解密的凭据在进程内存中的驻留" : "";
    let message = `数据库已恢复，请立即重启Certd服务以确保数据库连接和缓存生效${credentialReleaseTip}。`;
    if (preRestoreFilename) {
      message = `数据库已恢复；恢复前已自动生成备份：${preRestoreFilename}。请立即重启Certd服务以确保数据库连接和缓存生效${credentialReleaseTip}。`;
      if (res.preRestoreBackup?.recoverableAfterRestore === false) {
        message = `数据库已恢复；恢复前已自动生成备份：${preRestoreFilename}，但备份实例身份与当前实例不一致（${instanceStatus}），当前实例原有的系统加密密钥和签名密钥可能已被源实例数据库覆盖。如未来需要回退，请使用原实例密钥材料，并导入原实例签名公钥后手动恢复恢复前备份。请立即重启Certd服务${credentialReleaseTip}。`;
      }
    }
    if (res.runtimeReloadWarning) {
      message += res.runtimeReloadWarning;
    }
    message += uploadMessage;
    return this.ok({
      filename: body?.filename,
      databaseType: res.manifest.database_type,
      encryption: res.encryption,
      format: res.format,
      envelopeVerification: res.envelopeVerification,
      instanceCheck: res.instanceCheck,
      preRestoreBackupFilename: preRestoreFilename,
      preRestoreBackup: res.preRestoreBackup,
      preRestoreBackupRecoverable: res.preRestoreBackup?.recoverableAfterRestore ?? true,
      preRestoreBackupWarning: res.preRestoreBackup?.warning,
      runtimeReloadWarning: res.runtimeReloadWarning,
      uploads,
      message,
    });
    } finally {
      this.clearSensitiveBody(body);
      this.clearSensitiveBody(restoreReq);
    }
  }

  @Post("/delete", { description: "sys:settings:edit", summary: "删除数据库备份文件" })
  async delete(@Body(ALL) body: any) {
    this.assertStepUp(body?.verifyToken, "删除数据库备份文件");
    const res = await this.service.deleteBackupFile({ dir: body?.dir, filename: body?.filename });
    await this.auditLog({ content: `删除数据库备份文件：${res.filename}` });
    return this.ok(res);
  }

  @Post("/schedule/get", { description: "sys:settings:view", summary: "查询数据库备份设置" })
  async getSchedule() {
    return this.ok(await this.service.getBackupSchedule());
  }

  @Post("/schedule/save", { description: "sys:settings:edit", summary: "保存数据库备份设置" })
  async saveSchedule(@Body(ALL) body: any) {
    let scheduleReq: any;
    try {
      this.assertStepUp(body?.verifyToken, "修改数据库备份设置");
      scheduleReq = {
        backupDir: body?.backupDir,
        cron: body?.cron,
        filePrefix: body?.filePrefix,
        withUpload: body?.withUpload,
        pgDumpPath: body?.pgDumpPath,
        retainDays: body?.retainDays,
        maxBackupCount: body?.maxBackupCount,
      };
      if (body?.backupPassword !== undefined) {
        scheduleReq.backupPassword = body.backupPassword;
      }
      if (body?.encryption !== undefined) {
        scheduleReq.encryption = body.encryption;
      }
      if (body?.clearBackupPassword === true) {
        scheduleReq.clearBackupPassword = true;
      }
      if (body?.backupKey !== undefined) {
        scheduleReq.backupKey = body.backupKey;
      }
      const res = await this.service.saveBackupSchedule(scheduleReq);
      await this.auditLog({ content: `修改数据库备份设置（cron:${res.cron || "关闭"}）` });
      return this.ok(res);
    } finally {
      this.clearSensitiveBody(body);
      this.clearSensitiveBody(scheduleReq);
    }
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
