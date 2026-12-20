import assert from "node:assert/strict";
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
});
