import assert from "node:assert/strict";
import path from "node:path";
import { securityCache } from "@certd/basic";
import { SysDbBackupController } from "./db-backup-controller.js";

describe("SysDbBackupController 恢复2FA校验", () => {
  function createController() {
    const calls: any[] = [];
    const controller: any = new SysDbBackupController();
    controller.ctx = { user: { id: 7 } } as any;
    controller.service = {
      async restoreBackup(req: any) {
        calls.push(req);
        return {
          manifest: { database_type: "sqlite" },
          databaseFile: "dump.sqlite",
          encryption: "none",
          signature: { status: "valid", verified: true },
          preRestoreBackup: { filename: "Certd_db_backup_prerestore_test-encrypt.zip", path: "/tmp/pre.zip", encryption: "password" },
        };
      },
      async runBackup(req: any) {
        calls.push({ method: "runBackup", req });
        return { filename: "backup.zip", path: "/data/backup.zip", size: 10, sha256: "abc", summary: {}, encryption: "none" };
      },
      async listFiles(req: any) {
        return { dir: "/data/certd_backup", resolvedDir: "/data/certd_backup", exists: true, files: [], req };
      },
      async getBackupDir() {
        calls.push({ method: "getBackupDir" });
        return { dir: "certd_backup", resolvedDir: "/data/certd_backup" };
      },
      async saveBackupDir(dir: any) {
        calls.push({ method: "saveBackupDir", dir });
        return { dir, resolvedDir: dir };
      },
      async getBackupSchedule() {
        calls.push({ method: "getBackupSchedule" });
        return { cron: "0 0 3 * * *", filePrefix: "Certd_db_backup", withUpload: true, backupKey: "", hasBackupPassword: true, pgDumpPath: "", retainDays: 0, maxBackupCount: 0 };
      },
      async saveBackupSchedule(req: any) {
        calls.push({ method: "saveBackupSchedule", req });
        return { cron: req.cron, filePrefix: req.filePrefix, withUpload: req.withUpload, backupKey: req.backupKey || "", hasBackupPassword: Boolean(req.backupPassword), pgDumpPath: req.pgDumpPath || "", retainDays: req.retainDays || 0, maxBackupCount: req.maxBackupCount || 0 };
      },
      async previewBackup(req: any) {
        return { needCredential: false, encryption: "plain", manifest: { format_version: 1, database_type: "sqlite", created_at: "", files: [] }, databaseFile: "dump.sqlite" };
      },
      async getBackupInfo() {
        calls.push({ method: "getBackupInfo" });
        return { dbType: "sqlite", pgDumpAvailable: true, pgDumpPathRequired: false };
      },
      async getSigningKeys() {
        calls.push({ method: "getSigningKeys" });
        return { local: { keyId: "local-key", signer: "CN=Certd", publicKeyPem: "PUB", source: "local" }, imported: [], encryption: [] };
      },
      async recordEncryptionPublicKey(req: any) {
        calls.push({ method: "recordEncryptionPublicKey", req });
        return {
          recordedKey: { keyId: "enc-key", signer: "CN=Certd Backup Encryption ENCKEY01", publicKeyPem: "ENC-PUB", source: "local", usage: "encryption", remark: req.remark },
          local: null,
          imported: [],
          encryption: [{ keyId: "enc-key", signer: "CN=Certd Backup Encryption ENCKEY01", publicKeyPem: "ENC-PUB", source: "local", usage: "encryption", remark: req.remark }],
        };
      },
      async importTrustedSigningKey(req: any) {
        calls.push({ method: "importTrustedSigningKey", req });
        return { importedKey: { keyId: "abc", signer: "CN=Certd", publicKeyPem: "PUB", source: "imported" }, local: null, imported: [] };
      },
      async deleteTrustedSigningKey(req: any) {
        calls.push({ method: "deleteTrustedSigningKey", req });
        return { local: null, imported: [] };
      },
      async updateTrustedSigningKeyRemark(req: any) {
        calls.push({ method: "updateTrustedSigningKeyRemark", req });
        return { updatedKey: { keyId: "abc", remark: req.remark, publicKeyPem: "PUB", signer: "CN=Certd", source: "imported" }, local: null, imported: [] };
      },
      async deleteBackupFile(req: any) {
        calls.push({ method: "deleteBackupFile", req });
        return { filename: req.filename };
      },
      async prepareBackupDownload(req: any) {
        calls.push({ method: "prepareBackupDownload", req });
        return { filename: req.filename, filePath: path.resolve("package.json"), encryption: "key" };
      },
    };
    controller.auditLog = async () => {};
    return { controller, calls };
  }

  function issueToken(token: string, userId: number, ageMs = 0) {
    securityCache.set(`secret_access_2fa:${token}`, userId, { ttl: 60 * 1000 });
    securityCache.set(`secret_access_2fa_ts:${token}`, Date.now() - ageMs, { ttl: 60 * 1000 });
  }

  it("缺少2FA令牌时拒绝恢复且不执行恢复操作", async () => {
    const { controller, calls } = createController();
    await assert.rejects(
      () => controller.restore({ dir: "certd_backup", filename: "backup.zip" }),
      /请重新完成 2FA 或 Passkey 验证/
    );
    assert.equal(calls.length, 0);
  });

  it("过期或属于其他用户的2FA令牌被拒绝", async () => {
    const { controller, calls } = createController();
    issueToken("expired-token", 7, 20 * 1000);
    await assert.rejects(() => controller.restore({ dir: "certd_backup", filename: "backup.zip", verifyToken: "expired-token" }), /请重新完成 2FA/);
    issueToken("other-user-token", 8);
    await assert.rejects(() => controller.restore({ dir: "certd_backup", filename: "backup.zip", verifyToken: "other-user-token" }), /请重新完成 2FA/);
    assert.equal(calls.length, 0);
  });

  it("新鲜2FA令牌校验通过后一次性消费并执行恢复", async () => {
    const { controller, calls } = createController();
    issueToken("fresh-token", 7);
    const res = await controller.restore({
      dir: "certd_backup",
      filename: "backup.zip",
      password: "zip-pass",
      verifyToken: "fresh-token",
    });
    assert.equal(res.data.databaseType, "sqlite");
    assert.equal(res.data.preRestoreBackupFilename, "Certd_db_backup_prerestore_test-encrypt.zip");
    assert.match(res.data.message, /恢复前已自动生成加密备份/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].filename, "backup.zip");
    assert.equal(calls[0].password, "zip-pass");
    assert.equal("acceptSignatureRisk" in calls[0], false);
    assert.equal(securityCache.get("secret_access_2fa:fresh-token"), undefined);
    assert.equal(securityCache.get("secret_access_2fa_ts:fresh-token"), undefined);
    await assert.rejects(
      () => controller.restore({ dir: "certd_backup", filename: "backup.zip", password: "zip-pass", verifyToken: "fresh-token" }),
      /请重新完成 2FA 或 Passkey 验证/
    );
    assert.equal(calls.length, 1);
  });

  it("跨实例恢复成功时响应和审计明确提示恢复前备份可能无法独立解密", async () => {
    const { controller } = createController();
    const audit: any[] = [];
    controller.auditLog = async (bean: any) => audit.push(bean);
    controller.service.restoreBackup = async () => ({
      manifest: { database_type: "sqlite" },
      databaseFile: "dump.sqlite",
      encryption: "none",
      signature: { status: "valid", verified: true },
      instanceCheck: { status: "different", requiresConfirmation: true, currentInstanceId: "inst-b", backupInstanceId: "inst-a" },
      pendingAutoBackupKeyInMemory: true,
      preRestoreBackup: {
        filename: "Certd_db_backup_prerestore_test-encrypt.zip.enc",
        path: "/tmp/pre.zip.enc",
        encryption: "key",
        recoverableAfterRestore: false,
        pendingAutoBackupKeyInMemory: true,
        warning: "跨实例恢复后恢复前备份可能无法独立解密",
      },
    });
    issueToken("cross-instance-token", 7);
    const res = await controller.restore({
      dir: "certd_backup",
      filename: "from-a.zip",
      verifyToken: "cross-instance-token",
      acceptInstanceMismatchRisk: true,
    });
    assert.equal(res.data.instanceCheck.status, "different");
    assert.equal(res.data.preRestoreBackupRecoverable, false);
    assert.equal(res.data.pendingAutoBackupKeyInMemory, true);
    assert.equal(res.data.preRestoreBackup.pendingAutoBackupKeyInMemory, true);
    assert.match(res.data.message, /系统加密密钥可能已被源实例数据库覆盖/);
    assert.match(res.data.message, /临时载入当前进程内存/);
    assert.match(res.data.message, /销毁内存中的自动备份密钥/);
    assert.match(audit[0].content, /实例身份:different/);
    assert.match(audit[0].content, /跨实例恢复/);
  });

  it("恢复接口透传显式实例不一致风险确认参数", async () => {
    const { controller, calls } = createController();
    issueToken("risk-token", 7);
    await controller.restore({ dir: "certd_backup", filename: "backup.zip", verifyToken: "risk-token", acceptInstanceMismatchRisk: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].acceptInstanceMismatchRisk, true);
  });

  it("记录前端生成的备份加密公钥并记录审计", async () => {
    const { controller, calls } = createController();
    const audit: any[] = [];
    controller.auditLog = async (bean: any) => audit.push(bean);
    const res = await controller.recordEncryptionKey({ publicKey: "ENC-PUB", remark: "自动生成：2026-12-20 12:00:00" });
    assert.equal(res.data.recordedKey.keyId, "enc-key");
    assert.equal(res.data.encryption.length, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "recordEncryptionPublicKey");
    assert.equal(calls[0].req.publicKey, "ENC-PUB");
    assert.match(audit[0].content, /记录前端生成的备份加密公钥/);
  });

  it("手动备份接口无需2FA并透传白名单参数、记录审计", async () => {
    const { controller, calls } = createController();
    const audit: any[] = [];
    controller.auditLog = async (bean: any) => {
      audit.push(bean);
    };
    const res = await controller.run({
      dir: "/backup",
      filePrefix: "MyBackup",
      withUpload: false,
      backupPassword: "secret",
      backupKey: "",
      pgDumpPath: "/usr/bin/pg_dump",
      ignoredField: "should-not-pass",
    });
    assert.equal(res.data.filename, "backup.zip");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "runBackup");
    assert.equal(calls[0].req.dir, "/backup");
    assert.equal(calls[0].req.filePrefix, "MyBackup");
    assert.equal(calls[0].req.withUpload, false);
    assert.equal(calls[0].req.backupPassword, "secret");
    assert.equal(calls[0].req.pgDumpPath, "/usr/bin/pg_dump");
    assert.equal("retainDays" in calls[0].req, false);
    assert.equal("allowMysqlEngineCheckFailure" in calls[0].req, false);
    assert.equal("ignoredField" in calls[0].req, false);
    assert.equal(audit.length, 1);
    assert.match(audit[0].content, /手动执行数据库备份/);
  });

  it("手动备份禁止跳过MySQL一致性检查及设置保留天数", async () => {
    const { controller, calls } = createController();
    await assert.rejects(
      () => controller.run({ dir: "/backup", backupPassword: "secret", allowMysqlEngineCheckFailure: true }),
      /手动备份不允许跳过MySQL一致性检查/
    );
    await assert.rejects(
      () => controller.run({ dir: "/backup", backupPassword: "secret", retainDays: 7 }),
      /手动备份不支持设置保留天数/
    );
    assert.equal(calls.length, 0);
  });

  it("手动备份未配置加密时必须显式确认允许明文备份", async () => {
    const { controller, calls } = createController();
    await assert.rejects(
      () => controller.run({ dir: "/backup" }),
      /将生成未加密备份/
    );
    assert.equal(calls.length, 0);
    const res = await controller.run({ dir: "/backup", allowPlaintext: true });
    assert.equal(res.data.filename, "backup.zip");
    assert.equal(calls.length, 1);
  });

  it("备份目录配置接口需要2FA并记录审计", async () => {
    const { controller, calls } = createController();
    const audit: any[] = [];
    controller.auditLog = async (bean: any) => audit.push(bean);
    const dirRes = await controller.getDir();
    assert.equal(dirRes.data.dir, "certd_backup");
    await assert.rejects(() => controller.saveDir({ dir: "/data/backups" }), /请重新完成 2FA/);
    issueToken("dir-token", 7);
    const saved = await controller.saveDir({ dir: "/data/backups", verifyToken: "dir-token" });
    assert.equal(saved.data.dir, "/data/backups");
    assert.equal(calls.filter(item => item.method === "saveBackupDir").length, 1);
    assert.match(audit[0].content, /修改数据库备份目录/);
  });

  it("查询数据库备份配置信息返回当前数据库类型与pg_dump状态", async () => {
    const { controller, calls } = createController();
    const res = await controller.info();
    assert.equal(res.data.dbType, "sqlite");
    assert.equal(res.data.pgDumpPathRequired, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "getBackupInfo");
  });

  it("下载备份文件接口要求2FA并记录审计", async () => {
    const { controller, calls } = createController();
    const audit: any[] = [];
    controller.auditLog = async (bean: any) => audit.push(bean);
    controller.ctx.attachment = () => {};
    controller.ctx.set = () => {};
    await assert.rejects(() => controller.download({ dir: "certd_backup", filename: "backup.zip.enc" }), /请重新完成 2FA/);
    assert.equal(calls.length, 0);
    issueToken("download-token", 7);
    const res = await controller.download({ dir: "certd_backup", filename: "backup.zip.enc", verifyToken: "download-token" });
    assert.ok(res);
    if (typeof res.destroy === "function") {
      res.destroy();
    }
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "prepareBackupDownload");
    assert.equal(calls[0].req.filename, "backup.zip.enc");
    assert.match(audit[0].content, /下载数据库备份文件/);
  });

  it("签名公钥管理接口要求2FA并记录审计", async () => {
    const { controller, calls } = createController();
    const audit: any[] = [];
    controller.auditLog = async (bean: any) => audit.push(bean);
    await assert.rejects(() => controller.importSigningKey({ publicKey: "PUB" }), /请重新完成 2FA/);
    await assert.rejects(() => controller.deleteSigningKey({ keyId: "abc" }), /请重新完成 2FA/);
    assert.equal(calls.length, 0);

    issueToken("signing-token", 7);
    const res = await controller.importSigningKey({ publicKey: "PUB", remark: "实例A", verifyToken: "signing-token" });
    assert.equal(res.data.importedKey.keyId, "abc");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "importTrustedSigningKey");
    assert.equal(calls[0].req.publicKey, "PUB");
    assert.equal(calls[0].req.remark, "实例A");
    assert.match(audit[0].content, /导入数据库备份签名信任公钥/);

    await assert.rejects(() => controller.updateSigningKey({ keyId: "abc", remark: "x" }), /请重新完成 2FA/);
    issueToken("update-token", 7);
    const updated = await controller.updateSigningKey({ keyId: "abc", remark: "新备注", verifyToken: "update-token" });
    assert.equal(updated.data.updatedKey.remark, "新备注");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].method, "updateTrustedSigningKeyRemark");
    assert.equal(calls[1].req.keyId, "abc");
    assert.equal(calls[1].req.remark, "新备注");
    assert.match(audit[1].content, /修改数据库备份签名信任公钥备注/);

    issueToken("delete-token", 7);
    await controller.deleteSigningKey({ keyId: "abc", verifyToken: "delete-token" });
    assert.equal(calls.length, 3);
    assert.equal(calls[2].method, "deleteTrustedSigningKey");
    assert.equal(calls[2].req.keyId, "abc");
    assert.match(audit[2].content, /删除数据库备份签名信任公钥/);

    const keys = await controller.getSigningKeys();
    assert.equal(keys.data.local.keyId, "local-key");
    assert.equal(calls.length, 4);
  });
  it("定时备份配置接口要求2FA并记录审计", async () => {
    const { controller, calls } = createController();
    const audit: any[] = [];
    controller.auditLog = async (bean: any) => audit.push(bean);
    const info = await controller.getSchedule();
    assert.equal(info.data.cron, "0 0 3 * * *");
    await assert.rejects(() => controller.saveSchedule({ cron: "0 0 3 * * *", backupPassword: "secret" }), /请重新完成 2FA/);
    assert.equal(calls.filter(item => item.method === "saveBackupSchedule").length, 0);

    issueToken("schedule-token", 7);
    const saved = await controller.saveSchedule({
      cron: "0 0 3 * * *",
      filePrefix: "Scheduled",
      withUpload: true,
      backupPassword: "secret",
      retainDays: 7,
      maxBackupCount: 3,
      verifyToken: "schedule-token",
    });
    assert.equal(saved.data.cron, "0 0 3 * * *");
    assert.equal(saved.data.filePrefix, "Scheduled");
    const call = calls.find(item => item.method === "saveBackupSchedule");
    assert.equal(call.req.backupPassword, "secret");
    assert.equal(call.req.retainDays, 7);
    assert.equal(call.req.maxBackupCount, 3);
    assert.match(audit[0].content, /修改定时数据库备份设置/);
  });

  it("删除备份文件接口要求2FA并记录审计", async () => {
    const { controller, calls } = createController();
    const audit: any[] = [];
    controller.auditLog = async (bean: any) => audit.push(bean);
    await assert.rejects(() => controller.delete({ dir: "certd_backup", filename: "backup.zip" }), /请重新完成 2FA/);
    assert.equal(calls.length, 0);
    issueToken("delete-file-token", 7);
    const res = await controller.delete({ dir: "certd_backup", filename: "backup.zip", verifyToken: "delete-file-token" });
    assert.equal(res.data.filename, "backup.zip");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "deleteBackupFile");
    assert.equal(calls[0].req.filename, "backup.zip");
    assert.match(audit[0].content, /删除数据库备份文件/);
  });
});
