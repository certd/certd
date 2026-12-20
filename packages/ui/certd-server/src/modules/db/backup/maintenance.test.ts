import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beginRestoreBackgroundTask, enterRestoreMaintenance, isRestoreMaintenanceActive, leaveRestoreMaintenance, restoreMaintenance } from "./maintenance.js";

describe("数据库恢复维护态", () => {
  it("等待在途写请求和后台任务结束，并拒绝并发恢复", async () => {
    leaveRestoreMaintenance();
    restoreMaintenance.beginHttpWriteRequest();
    const releaseTask = beginRestoreBackgroundTask();
    let entered = false;
    try {
      const entering = enterRestoreMaintenance(2000).then(() => {
        entered = true;
      });
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(entered, false);
      assert.equal(isRestoreMaintenanceActive(), true);
      await assert.rejects(() => enterRestoreMaintenance(100), /已有数据库恢复任务正在执行/);
      restoreMaintenance.endHttpWriteRequest();
      releaseTask();
      await entering;
      assert.equal(entered, true);
      assert.equal(isRestoreMaintenanceActive(), true);
      leaveRestoreMaintenance();
      assert.equal(isRestoreMaintenanceActive(), false);
    } finally {
      restoreMaintenance.endHttpWriteRequest();
      releaseTask();
      leaveRestoreMaintenance();
    }
  });

  it("在途任务超时未结束时拒绝进入维护态并恢复状态", async () => {
    leaveRestoreMaintenance();
    restoreMaintenance.beginHttpWriteRequest();
    try {
      await assert.rejects(() => enterRestoreMaintenance(30), /仍有业务写请求或后台任务正在执行/);
      assert.equal(isRestoreMaintenanceActive(), false);
    } finally {
      restoreMaintenance.endHttpWriteRequest();
      leaveRestoreMaintenance();
    }
  });

  it("故障保护状态持久化标记，支持在保护状态下重试恢复且超时不解除保护", async () => {
    leaveRestoreMaintenance();
    restoreMaintenance.clearCriticalFailure();
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-restore-critical-test-"));
    const marker = path.join(tempDir, ".db-restore-critical.json");
    try {
      restoreMaintenance.enterCriticalFailure("自动回滚失败", marker);
      assert.equal(isRestoreMaintenanceActive(), true);
      assert.equal(restoreMaintenance.getCriticalReason(), "自动回滚失败");
      const markerData = JSON.parse(await fs.promises.readFile(marker, "utf8"));
      assert.equal(markerData.reason, "自动回滚失败");

      restoreMaintenance.beginHttpWriteRequest();
      try {
        await assert.rejects(() => enterRestoreMaintenance(20), /仍有业务写请求或后台任务正在执行/);
        assert.equal(isRestoreMaintenanceActive(), true);
        assert.equal(restoreMaintenance.getCriticalReason(), "自动回滚失败");
      } finally {
        restoreMaintenance.endHttpWriteRequest();
      }
      await enterRestoreMaintenance(1000);
      assert.equal(isRestoreMaintenanceActive(), true);
      assert.equal(restoreMaintenance.getCriticalReason(), "自动回滚失败");

      restoreMaintenance.clearCriticalFailure(marker);
      assert.equal(fs.existsSync(marker), false);
      assert.equal(restoreMaintenance.getCriticalReason(), null);
      leaveRestoreMaintenance();
      assert.equal(isRestoreMaintenanceActive(), false);
    } finally {
      restoreMaintenance.clearCriticalFailure(marker);
      leaveRestoreMaintenance();
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });
});
