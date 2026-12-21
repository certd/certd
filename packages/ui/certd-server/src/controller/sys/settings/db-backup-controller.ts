import fs from "node:fs";
import { ALL, Body, Controller, Inject, Post, Provide } from "@midwayjs/core";
import { BaseController, PermissionException, ValidateException } from "@certd/lib-server";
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
    const backupPassword = String(body?.backupPassword || "");
    const backupKey = String(body?.backupKey || "").trim();
    if (body?.allowMysqlEngineCheckFailure === true) {
      throw new ValidateException("手动备份不允许跳过MySQL一致性检查");
    }
    if (body?.retainDays != null && body?.retainDays !== "" && Number(body?.retainDays) !== 0) {
      throw new ValidateException("手动备份不支持设置保留天数");
    }
    if (!backupPassword && !backupKey && body?.allowPlaintext !== true) {
      throw new ValidateException("当前未配置ZIP密码或RSA公钥，将生成未加密备份；请配置加密或显式确认允许明文备份");
    }
    const res = await this.service.runBackup({
      dir: body?.dir,
      filePrefix: body?.filePrefix,
      withUpload: body?.withUpload,
      backupPassword,
      backupKey,
      pgDumpPath: body?.pgDumpPath,
    });
    await this.auditLog({ content: `手动执行数据库备份：${res.filename}（加密:${res.encryption}）` });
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
    this.assertStepUp(body?.verifyToken, "恢复数据库备份");
    const res = await this.service.restoreBackup({
      dir: body?.dir,
      filename: body?.filename,
      password: body?.password,
      privateKey: body?.privateKey,
      privateKeyPassphrase: body?.privateKeyPassphrase,
      pgDumpPath: body?.pgDumpPath,
      overwriteUploads: body?.overwriteUploads === true,
      acceptInstanceMismatchRisk: body?.acceptInstanceMismatchRisk === true,
    });
    const preRestoreFilename = res.preRestoreBackup?.filename;
    const instanceStatus = res.instanceCheck?.status || "unknown";
    await this.auditLog({
      content: `从备份恢复数据库：${body?.filename}（类型:${res.manifest.database_type}，加密:${res.encryption}，签名:${res.signature?.status || "unknown"}，实例身份:${instanceStatus}，实例风险确认:${body?.acceptInstanceMismatchRisk === true ? "已确认" : "未确认"}${preRestoreFilename ? `，恢复前自动备份:${preRestoreFilename}${res.preRestoreBackup?.recoverableAfterRestore === false ? "（跨实例恢复，恢复前备份可能无法在恢复后实例独立解密）" : ""}` : ""}）`,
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
    const hasInstanceRisk = res.instanceCheck?.requiresConfirmation === true || res.preRestoreBackup?.recoverableAfterRestore === false;
    if (preRestoreFilename) {
      message = `数据库已恢复；恢复前已自动生成加密备份：${preRestoreFilename}。请重启Certd服务以确保数据库连接和缓存生效。`;
      if (hasInstanceRisk) {
        message = `数据库已恢复；恢复前已自动生成加密备份：${preRestoreFilename}，但该备份与当前实例身份/密钥不一致（${instanceStatus}），当前实例原有的系统加密密钥可能已被源实例数据库覆盖。自动备份密钥已临时载入当前进程内存，重启前可用于回退；确认无需回退后请立即重启 Certd 以重新加载恢复后的数据库和密钥并销毁内存中的自动备份密钥。若需长期保留自动备份，请提前离线保存当前实例的完整数据库、系统加密密钥及必要的密钥材料。`;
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
      instanceCheck: res.instanceCheck,
      preRestoreBackupFilename: preRestoreFilename,
      preRestoreBackup: res.preRestoreBackup,
      preRestoreBackupRecoverable: res.preRestoreBackup?.recoverableAfterRestore ?? true,
      preRestoreBackupWarning: res.preRestoreBackup?.warning,
      pendingAutoBackupKeyInMemory: res.pendingAutoBackupKeyInMemory === true,
      pendingAutoBackupKeyCount: res.pendingAutoBackupKeyCount || 0,
      runtimeReloadWarning: res.runtimeReloadWarning,
      uploads,
      message,
    });
  }

  @Post("/download", { description: "sys:settings:view", summary: "下载数据库备份文件" })
  async download(@Body(ALL) body: any) {
    this.assertStepUp(body?.verifyToken, "下载数据库备份文件");
    const file = await this.service.prepareBackupDownload({ dir: body?.dir, filename: body?.filename });
    await this.auditLog({ content: `下载数据库备份文件：${file.filename}（加密:${file.encryption}）` });
    this.ctx.attachment(file.filename);
    this.ctx.set("Content-Type", "application/octet-stream");
    return fs.createReadStream(file.filePath);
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
      backupPassword: body?.backupPassword,
      clearBackupPassword: body?.clearBackupPassword === true,
      backupKey: body?.backupKey,
      pgDumpPath: body?.pgDumpPath,
      retainDays: body?.retainDays,
      maxBackupCount: body?.maxBackupCount,
    });
    await this.auditLog({ content: `修改定时数据库备份设置（cron:${res.cron || "关闭"}，加密:${res.backupKey ? "RSA公钥" : res.hasBackupPassword ? "ZIP密码" : "无"}）` });
    return this.ok(res);
  }

  @Post("/signingKey/get", { description: "sys:settings:view", summary: "查询数据库备份签名公钥" })
  async getSigningKeys() {
    return this.ok(await this.service.getSigningKeys());
  }

  @Post("/signingKey/recordEncryption", { description: "sys:settings:edit", summary: "记录前端生成的备份加密公钥" })
  async recordEncryptionKey(@Body(ALL) body: any) {
    const res = await this.service.recordEncryptionPublicKey({ publicKey: body?.publicKey, remark: body?.remark });
    await this.auditLog({ content: `记录前端生成的备份加密公钥（指纹:${res.recordedKey?.keyId || ""}）` });
    return this.ok(res);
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
