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
    assert.equal(securityCache.get("secret_access_2fa:fresh-token"), undefined);
    assert.equal(securityCache.get("secret_access_2fa_ts:fresh-token"), undefined);
    await assert.rejects(
      () => controller.restore({ dir: "certd_backup", filename: "backup.zip", password: "zip-pass", verifyToken: "fresh-token" }),
      /请重新完成 2FA 或 Passkey 验证/
    );
    assert.equal(calls.length, 1);
  });

  it("手动备份接口透传白名单参数并记录审计", async () => {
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
      retainDays: 7,
      pgDumpPath: "/usr/bin/pg_dump",
      allowMysqlEngineCheckFailure: true,
      ignoredField: "should-not-pass",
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
});
