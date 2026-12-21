import assert from "node:assert/strict";
import { securityCache } from "@certd/basic";
import { SysDbBackupController } from "./db-backup-controller.js";

function createController() {
  const calls: Record<string, any[]> = {};
  const record = (name: string) => async (payload: any) => {
    calls[name] = calls[name] || [];
    calls[name].push(payload);
    return { ok: true, payload };
  };
  const controller: any = new SysDbBackupController();
  controller.getUserId = () => 7;
  controller.ok = (value: any) => value;
  controller.auditLog = async () => {};
  controller.service = {
    saveBackupDir: record("saveBackupDir"),
    deleteBackupFile: record("deleteBackupFile"),
    saveBackupSchedule: record("saveBackupSchedule"),
    importTrustedSigningKey: record("importTrustedSigningKey"),
    updateTrustedSigningKeyRemark: record("updateTrustedSigningKeyRemark"),
    deleteTrustedSigningKey: record("deleteTrustedSigningKey"),
    runBackup: record("runBackup"),
    previewBackup: record("previewBackup"),
    restoreBackup: async (payload: any) => {
      calls.restoreBackup = calls.restoreBackup || [];
      calls.restoreBackup.push(payload);
      return {
        manifest: { database_type: "sqlite" },
        signature: { status: "valid" },
        instanceCheck: { status: "same", requiresConfirmation: false },
        preRestoreBackup: { filename: "Certd_db_backup_prerestore_test.zip", recoverableAfterRestore: true },
        uploads: undefined,
      };
    },
  };
  return { controller, calls };
}

function token(name: string, userId: number, issuedAt = Date.now()) {
  securityCache.set(`secret_access_2fa:${name}`, userId, { ttl: 60000 });
  securityCache.set(`secret_access_2fa_ts:${name}`, issuedAt, { ttl: 60000 });
  return name;
}

describe("SysDbBackupController 二次验证保护", () => {
  it("敏感管理操作缺少或过期验证令牌时拒绝且不产生副作用", async () => {
    const { controller, calls } = createController();
    await assert.rejects(() => controller.saveDir({ dir: "/tmp/backups" }), /2FA/);
    await assert.rejects(() => controller.delete({ filename: "a.zip" }), /2FA/);
    await assert.rejects(() => controller.saveSchedule({ cron: "0 0 3 * * *" }), /2FA/);
    await assert.rejects(() => controller.importSigningKey({ publicKey: "pem" }), /2FA/);
    await assert.rejects(() => controller.updateSigningKey({ keyId: "k", remark: "r" }), /2FA/);
    await assert.rejects(() => controller.deleteSigningKey({ keyId: "k" }), /2FA/);
    await assert.rejects(() => controller.restore({ filename: "a.zip" }), /2FA/);

    const expired = token("expired-token", 7, Date.now() - 11 * 1000);
    await assert.rejects(() => controller.delete({ filename: "a.zip", verifyToken: expired }), /2FA/);
    const otherUser = token("other-user-token", 8);
    await assert.rejects(() => controller.delete({ filename: "a.zip", verifyToken: otherUser }), /2FA/);
    assert.equal(Object.keys(calls).length, 0);
  });

  it("有效验证令牌一次性消费，验证通过后执行对应操作", async () => {
    const { controller, calls } = createController();
    const verifyToken = token("valid-delete-token", 7);
    await controller.delete({ filename: "a.zip", verifyToken });
    assert.deepEqual(calls.deleteBackupFile, [{ dir: undefined, filename: "a.zip" }]);
    await assert.rejects(() => controller.delete({ filename: "b.zip", verifyToken }), /2FA/);
    assert.equal(calls.deleteBackupFile.length, 1);
  });
});

describe("SysDbBackupController 恢复数据库", () => {
  it("有效验证令牌透传恢复参数并返回恢复前自动备份信息", async () => {
    const { controller, calls } = createController();
    const verifyToken = token("valid-restore-token", 7);
    const res = await controller.restore({
      dir: "/tmp/backups",
      filename: "backup.zip",
      pgDumpPath: "/usr/bin/pg_dump",
      overwriteUploads: true,
      acceptInstanceMismatchRisk: true,
      verifyToken,
    });
    assert.deepEqual(calls.restoreBackup, [
      {
        dir: "/tmp/backups",
        filename: "backup.zip",
        pgDumpPath: "/usr/bin/pg_dump",
        overwriteUploads: true,
        acceptInstanceMismatchRisk: true,
      },
    ]);
    assert.equal(res.preRestoreBackupFilename, "Certd_db_backup_prerestore_test.zip");
    assert.equal(res.preRestoreBackupRecoverable, true);
    assert.match(res.message, /恢复前已自动生成备份/);
    await assert.rejects(() => controller.restore({ filename: "backup.zip", verifyToken }), /2FA/);
  });
});
