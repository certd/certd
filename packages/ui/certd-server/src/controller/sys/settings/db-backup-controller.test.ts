import assert from "node:assert/strict";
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
      async previewBackup(req: any) {
        return { needCredential: false, encryption: "plain", manifest: { format_version: 1, database_type: "sqlite", created_at: "", files: [] }, databaseFile: "dump.sqlite" };
      },
      async getSigningKeys() {
        calls.push({ method: "getSigningKeys" });
        return { local: { keyId: "local-key", signer: "CN=Certd", publicKeyPem: "PUB", source: "local" }, imported: [] };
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
        return { filename: req.filename, filePath: "/tmp/none", encryption: "key" };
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

  it("手动备份接口要求2FA并透传白名单参数、记录审计", async () => {
    const { controller, calls } = createController();
    const audit: any[] = [];
    controller.auditLog = async (bean: any) => {
      audit.push(bean);
    };
    issueToken("run-token", 7);
    const res = await controller.run({
      dir: "/backup",
      filePrefix: "MyBackup",
      withUpload: false,
      backupPassword: "secret",
      backupKey: "",
      retainDays: 7,
      pgDumpPath: "/usr/bin/pg_dump",
      allowMysqlEngineCheckFailure: true,
      ignoredField: "should-not-pass",
      verifyToken: "run-token",
    });
    assert.equal(res.data.filename, "backup.zip");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "runBackup");
    assert.equal(calls[0].req.dir, "/backup");
    assert.equal(calls[0].req.filePrefix, "MyBackup");
    assert.equal(calls[0].req.withUpload, false);
    assert.equal(calls[0].req.backupPassword, "secret");
    assert.equal(calls[0].req.retainDays, 7);
    assert.equal(calls[0].req.allowMysqlEngineCheckFailure, true);
    assert.equal("ignoredField" in calls[0].req, false);
    assert.equal(audit.length, 1);
    assert.match(audit[0].content, /手动执行数据库备份/);
  });

  it("手动备份缺少2FA令牌时拒绝执行", async () => {
    const { controller, calls } = createController();
    await assert.rejects(
      () => controller.run({ dir: "/backup", backupPassword: "secret" }),
      /请重新完成 2FA 或 Passkey 验证/
    );
    assert.equal(calls.length, 0);
  });

  it("手动备份未配置加密时必须显式确认允许明文备份", async () => {
    const { controller, calls } = createController();
    issueToken("plain-token-1", 7);
    await assert.rejects(
      () => controller.run({ dir: "/backup", verifyToken: "plain-token-1" }),
      /将生成未加密备份/
    );
    assert.equal(calls.length, 0);
    issueToken("plain-token-2", 7);
    const res = await controller.run({ dir: "/backup", allowPlaintext: true, verifyToken: "plain-token-2" });
    assert.equal(res.data.filename, "backup.zip");
    assert.equal(calls.length, 1);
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
