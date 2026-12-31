import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { securityCache } from "@certd/basic";
import { DbBackupSettingService } from "../../../modules/db/db-backup-setting-service.js";
import { SysDbBackupController } from "./db-backup-controller.js";

function createController() {
  const calls: Record<string, any[]> = {};
  const snapshot = (payload: any) => {
    if (payload && typeof payload === "object") {
      return { ...payload };
    }
    return payload;
  };
  const record = (name: string) => async (payload: any) => {
    calls[name] = calls[name] || [];
    calls[name].push(snapshot(payload));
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
    startBackup: record("startBackup"),
    previewBackup: record("previewBackup"),
    getBackupFileIdentity: async (req: any) => ({
      dir: req?.dir || "",
      filename: req?.filename || "",
      filePath: `/canonical/backups/${String(req?.filename || "")}`,
    }),
    restoreBackup: async (payload: any) => {
      calls.restoreBackup = calls.restoreBackup || [];
      calls.restoreBackup.push(snapshot(payload));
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

describe("SysDbBackupController 下载数据库备份", () => {
  it("以备份文件名返回经服务端解析的备份文件流", async () => {
    const { controller } = createController();
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-controller-download-"));
    const filename = "Certd_db_backup_manual_test_SQLite.zip";
    const filePath = path.join(tempDir, filename);
    const attachments: string[] = [];
    const downloadRequests: any[] = [];
    const headers = new Map<string, string>();
    try {
      await fs.promises.writeFile(filePath, "backup-content");
      controller.ctx = {
        attachment(value: string) {
          attachments.push(value);
        },
        set(name: string, value: string) {
          headers.set(name, value);
        },
      };
      controller.service.getBackupFileForDownload = async (req: any) => {
        downloadRequests.push({ ...req });
        return { dir: req.dir, filename: req.filename, filePath };
      };

      const stream = await controller.download("/tmp/backups", filename);

      assert.deepEqual(downloadRequests, [{ dir: "/tmp/backups", filename }]);
      assert.deepEqual(attachments, [filename]);
      assert.equal(headers.get("Content-Type"), "application/octet-stream");
      assert.equal((stream as any).path, filePath);
      (stream as any).destroy();
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("SysDbBackupController 导入数据库备份", () => {
  it("校验二次验证并透传文件流和文件名", async () => {
    const { controller } = createController();
    const verifyToken = token("valid-import-backup-token", 7);
    const source = Readable.from([Buffer.from("backup-content")]);
    const requests: any[] = [];
    controller.ctx = {
      get(name: string) {
        return name === "x-verify-token" ? verifyToken : "";
      },
      req: source,
    };
    controller.service.importBackupFile = async (req: any) => {
      requests.push(req);
      return { dir: "/tmp/backups", filename: req.filename };
    };

    const result = await controller.importBackup("uploaded-backup.zip");

    assert.equal(result.filename, "uploaded-backup.zip");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].filename, "uploaded-backup.zip");
    assert.equal(requests[0].source, source);
    await assert.rejects(() => controller.importBackup("again.zip"), /2FA/);
  });
});

describe("SysDbBackupController 异步备份状态", () => {
  it("提交备份后立即返回运行中的任务", async () => {
    const { controller, calls } = createController();
    const task = { taskId: "backup-task-1", name: "manual-backup-1", status: "running" };
    controller.service.startBackup = async (req: any) => {
      calls.startBackup = [{ ...req }];
      return task;
    };
    const result = await controller.run({ dir: "/tmp/backups" });
    assert.equal(result.taskId, task.taskId);
    assert.deepEqual(calls.startBackup, [{ dir: "/tmp/backups", filePrefix: undefined, withUpload: undefined, pgDumpPath: undefined }]);
    assert.equal(result.status, "running");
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
      acceptUnknownSignerRisk: true,
      verifyToken,
    });
    assert.deepEqual(calls.restoreBackup, [
      {
        dir: "/tmp/backups",
        filename: "backup.zip",
        pgDumpPath: "/usr/bin/pg_dump",
        overwriteUploads: true,
        acceptInstanceMismatchRisk: true,
        acceptUnknownSignerRisk: true,
      },
    ]);
    assert.equal(res.preRestoreBackupFilename, "Certd_db_backup_prerestore_test.zip");
    assert.equal(res.preRestoreBackupRecoverable, true);
    assert.match(res.message, /恢复前已自动生成备份/);
    await assert.rejects(() => controller.restore({ filename: "backup.zip", verifyToken }), /2FA/);
  });
});

describe("SysDbBackupController 加密参数透传", () => {
  it("备份、预览、定时设置和恢复接口透传加密参数且审计不包含密码或私钥", async () => {
    const { controller, calls } = createController();
    const audits: string[] = [];
    controller.auditLog = async (entry: any) => {
      audits.push(String(entry?.content || ""));
    };
    const password = "zip-secret-password";
    const backupKey = "-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----";
    const privateKey = "-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----";
    const privateKeyPassphrase = "private-key-passphrase";

    const runBody: any = { dir: "/tmp/backups", filePrefix: "enc", withUpload: false, backupPassword: password, backupKey };
    await controller.run(runBody);
    assert.deepEqual(calls.startBackup[0], {
      dir: "/tmp/backups",
      filePrefix: "enc",
      withUpload: false,
      pgDumpPath: undefined,
      backupPassword: password,
      backupKey,
    });
    assert.equal(runBody.backupPassword, undefined);

    const previewBody: any = { dir: "/tmp/backups", filename: "enc.zip", password, privateKey, privateKeyPassphrase };
    await controller.preview(previewBody);
    assert.deepEqual(calls.previewBackup[0], {
      dir: "/tmp/backups",
      filename: "enc.zip",
      password,
      privateKey,
      privateKeyPassphrase,
    });
    assert.equal(previewBody.password, undefined);
    assert.equal(previewBody.privateKey, undefined);
    assert.equal(previewBody.privateKeyPassphrase, undefined);

    const scheduleToken = token("valid-schedule-enc-token", 7);
    await controller.saveSchedule({
      backupDir: "/tmp/backups",
      cron: "0 0 3 * * *",
      filePrefix: "enc",
      withUpload: false,
      encryption: "key",
      backupPassword: password,
      clearBackupPassword: true,
      backupKey,
      verifyToken: scheduleToken,
    });
    assert.deepEqual(calls.saveBackupSchedule[0], {
      backupDir: "/tmp/backups",
      cron: "0 0 3 * * *",
      filePrefix: "enc",
      withUpload: false,
      pgDumpPath: undefined,
      retainDays: undefined,
      maxBackupCount: undefined,
      encryption: "key",
      backupPassword: password,
      clearBackupPassword: true,
      backupKey,
    });

    const restoreToken = token("valid-restore-enc-token", 7);
    const restoreBody: any = {
      dir: "/tmp/backups",
      filename: "enc.zip",
      password,
      privateKey,
      privateKeyPassphrase,
      overwriteUploads: false,
      acceptInstanceMismatchRisk: false,
      verifyToken: restoreToken,
    };
    await controller.restore(restoreBody);
    assert.deepEqual(calls.restoreBackup[0], {
      dir: "/tmp/backups",
      filename: "enc.zip",
      pgDumpPath: undefined,
      overwriteUploads: false,
      acceptInstanceMismatchRisk: false,
      acceptUnknownSignerRisk: false,
      password,
      privateKey,
      privateKeyPassphrase,
    });
    assert.equal(restoreBody.password, undefined);
    assert.equal(restoreBody.privateKey, undefined);
    assert.equal(restoreBody.privateKeyPassphrase, undefined);
    const auditText = audits.join("\n");
    assert.equal(auditText.includes(password), false);
    assert.equal(auditText.includes(privateKeyPassphrase), false);
    assert.equal(auditText.includes("BEGIN PRIVATE KEY"), false);
  });
});

describe("SysDbBackupController 敏感参数清理", () => {
  it("复制后的请求参数在调用后被清理，二次验证失败时也清理原始请求体", async () => {
    const { controller } = createController();
    const refs: Record<string, any> = {};

    controller.service.startBackup = async (payload: any) => {
      refs.run = payload;
      return { taskId: "task-id", status: "running" };
    };
    const runBody: any = { dir: "/tmp/backups", filePrefix: "x", backupPassword: "p" };
    await controller.run(runBody);
    assert.equal(runBody.backupPassword, undefined);
    assert.equal(refs.run.backupPassword, undefined);

    controller.service.previewBackup = async (payload: any) => {
      refs.preview = payload;
      return { ok: true };
    };
    const previewBody: any = { dir: "/tmp/backups", filename: "x.zip", password: "p", privateKey: "k", privateKeyPassphrase: "pp" };
    await controller.preview(previewBody);
    assert.equal(previewBody.password, undefined);
    assert.equal(previewBody.privateKey, undefined);
    assert.equal(previewBody.privateKeyPassphrase, undefined);
    assert.equal(refs.preview.password, undefined);
    assert.equal(refs.preview.privateKey, undefined);
    assert.equal(refs.preview.privateKeyPassphrase, undefined);

    const deniedRestore: any = { filename: "x.zip", password: "p", privateKey: "k", privateKeyPassphrase: "pp" };
    await assert.rejects(() => controller.restore(deniedRestore), /2FA/);
    assert.equal(deniedRestore.password, undefined);
    assert.equal(deniedRestore.privateKey, undefined);
    assert.equal(deniedRestore.privateKeyPassphrase, undefined);

    const deniedSchedule: any = { cron: "0 0 3 * * *", backupPassword: "p" };
    await assert.rejects(() => controller.saveSchedule(deniedSchedule), /2FA/);
    assert.equal(deniedSchedule.backupPassword, undefined);

    const restoreToken = token("valid-clean-restore-token", 7);
    controller.service.restoreBackup = async (payload: any) => {
      refs.restore = payload;
      return {
        manifest: { database_type: "sqlite" },
        signature: { status: "valid" },
        instanceCheck: { status: "same", requiresConfirmation: false },
        preRestoreBackup: null,
        uploads: undefined,
      };
    };
    const restoreBody: any = { filename: "x.zip", password: "p", privateKey: "k", privateKeyPassphrase: "pp", verifyToken: restoreToken };
    await controller.restore(restoreBody);
    assert.equal(restoreBody.password, undefined);
    assert.equal(restoreBody.privateKey, undefined);
    assert.equal(restoreBody.privateKeyPassphrase, undefined);
    assert.equal(refs.restore.password, undefined);
    assert.equal(refs.restore.privateKey, undefined);
    assert.equal(refs.restore.privateKeyPassphrase, undefined);

    const scheduleToken = token("valid-clean-schedule-token", 7);
    controller.service.saveBackupSchedule = async (payload: any) => {
      refs.schedule = payload;
      return { cron: "0 0 3 * * *" };
    };
    const scheduleBody: any = { cron: "0 0 3 * * *", filePrefix: "x", backupPassword: "p", verifyToken: scheduleToken };
    await controller.saveSchedule(scheduleBody);
    assert.equal(scheduleBody.backupPassword, undefined);
    assert.equal(refs.schedule.backupPassword, undefined);
  });
});

describe("SysDbBackupController 预览解密失败限流", () => {
  it("成功预览普通备份不重置加密备份或用户失败计数，不同路径写法共享同一文件限流", async () => {
    const { controller } = createController();
    const audits: string[] = [];
    controller.auditLog = async (entry: any) => {
      audits.push(String(entry?.content || ""));
    };
    controller.getUserId = () => 70;
    let previewCalls = 0;
    controller.service.previewBackup = async (payload: any) => {
      previewCalls++;
      if (payload.filename === "encrypted.zip") {
        throw new Error("备份ZIP密码错误或认证失败");
      }
      return { ok: true };
    };
    const keysForFile = (filePath: string) => (controller as any).getPreviewFailureKeys(filePath);
    const encryptedKeys = keysForFile("/canonical/backups/encrypted.zip");
    const plainKeys = keysForFile("/canonical/backups/plain.zip");
    const secret = "wrong-password-secret";
    try {
      for (let index = 0; index < 4; index++) {
        const dir = index % 2 === 0 ? "/tmp/a" : "/tmp/a/../a";
        const body: any = { dir, filename: "encrypted.zip", password: secret, privateKey: "private-key-secret" };
        await assert.rejects(() => controller.preview(body), /密码错误/);
        assert.equal(body.password, undefined);
        assert.equal(body.privateKey, undefined);
      }
      await controller.preview({ filename: "plain.zip" });
      assert.equal(securityCache.get(encryptedKeys.fileKey), 4);
      assert.equal(securityCache.get(encryptedKeys.userKey), 4);
      assert.equal(securityCache.get(plainKeys.fileKey), undefined);

      await assert.rejects(() => controller.preview({ dir: "/tmp/b", filename: "encrypted.zip", password: secret }), /密码错误/);
      assert.equal(securityCache.get(encryptedKeys.fileKey), 5);
      assert.equal(securityCache.get(encryptedKeys.userKey), 5);
      const blockedBody: any = { filename: "other.zip", password: secret };
      await assert.rejects(() => controller.preview(blockedBody), /过于频繁/);
      assert.equal(blockedBody.password, undefined);
      assert.equal(previewCalls, 6);
      assert.equal(audits.length, 5);
      assert.equal(audits.join("\n").includes(secret), false);
      assert.equal(audits.join("\n").includes("private-key-secret"), false);
    } finally {
      securityCache.delete(encryptedKeys.userKey);
      securityCache.delete(encryptedKeys.fileKey);
      securityCache.delete(plainKeys.fileKey);
    }
  });
});

describe("SysDbBackupController 预览限流真实路径集成", () => {
  it("不同目录写法经服务端真实路径解析后命中同一文件限流", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-controller-path-"));
    try {
      const backupDir = path.join(tempDir, "backups");
      await fs.promises.mkdir(backupDir, { recursive: true });
      const filename = "encrypted.zip";
      await fs.promises.writeFile(path.join(backupDir, filename), "dummy");
      const settingService: any = new DbBackupSettingService();
      settingService.dataDir = path.join(tempDir, "data");
      settingService.staticFileConfig = { dirs: {} };
      settingService.sysSettingsService = {
        async getSetting(type: any) {
          const bean = new type();
          bean.backupDir = backupDir;
          return bean;
        },
        async saveSetting() {},
      };
      const controller: any = new SysDbBackupController();
      controller.getUserId = () => 77;
      controller.ok = (value: any) => value;
      controller.auditLog = async () => {};
      controller.service = {
        getBackupFileIdentity: settingService.getBackupFileIdentity.bind(settingService),
        previewBackup: async () => {
          throw new Error("备份ZIP密码错误或认证失败");
        },
      };
      const canonical = await settingService.getBackupFileIdentity({ filename });
      const expectedRealPath = await fs.promises.realpath(path.join(backupDir, filename));
      assert.equal(canonical.filePath, expectedRealPath);
      const altDir = `${backupDir}${path.sep}..${path.sep}backups`;
      const altIdentity = await settingService.getBackupFileIdentity({ dir: altDir, filename });
      assert.equal(altIdentity.filePath, expectedRealPath);
      const keys = (controller as any).getPreviewFailureKeys(expectedRealPath);
      try {
        for (let index = 0; index < 5; index++) {
          const dir = index % 2 === 0 ? backupDir : altDir;
          const body: any = { dir, filename, password: "wrong-password" };
          await assert.rejects(() => controller.preview(body), /密码错误/);
        }
        await assert.rejects(() => controller.preview({ dir: altDir, filename, password: "wrong-password" }), /过于频繁/);
        assert.equal(securityCache.get(keys.userKey), 5);
        assert.equal(securityCache.get(keys.fileKey), 5);
        assert.equal(crypto.createHash("sha256").update(expectedRealPath).digest("hex").length, 64);
      } finally {
        securityCache.delete(keys.userKey);
        securityCache.delete(keys.fileKey);
      }
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});
