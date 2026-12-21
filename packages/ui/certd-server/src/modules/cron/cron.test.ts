import assert from "node:assert/strict";
import { Cron } from "./cron.js";
import { beginRestoreBackgroundTask, enterRestoreMaintenance, leaveRestoreMaintenance } from "../db/backup/maintenance.js";

describe("Cron 单次任务维护态暂存", () => {
  it("维护期间注册的单次任务不丢失，维护结束后自动执行", async () => {
    leaveRestoreMaintenance();
    const logs: string[] = [];
    const cron = new Cron({
      logger: {
        info: (...args: any[]) => logs.push(args.join(" ")),
        warn: (...args: any[]) => logs.push(args.join(" ")),
        error: (...args: any[]) => logs.push(args.join(" ")),
      },
    });
    let runCount = 0;
    await enterRestoreMaintenance();
    cron.register({
      name: "once.cleanup",
      cron: "",
      job: async () => {
        runCount++;
      },
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(runCount, 0);
    assert.equal(cron.pendingOnceTasks.length, 1);
    leaveRestoreMaintenance();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(runCount, 1);
    assert.equal(cron.pendingOnceTasks.length, 0);
    assert.ok(logs.some(line => line.includes("已暂存")));
    assert.ok(logs.some(line => line.includes("执行暂存的单次任务")));
  });

  it("维护进入等待超时后暂存的单次任务在维护解除时恢复执行", async () => {
    leaveRestoreMaintenance();
    const cron = new Cron({
      logger: {
        info() {},
        warn() {},
        error() {},
      },
    });
    const releaseHold = beginRestoreBackgroundTask();
    let runCount = 0;
    try {
      const entering = enterRestoreMaintenance(50);
      cron.register({
        name: "once.timeout",
        cron: "",
        job: async () => {
          runCount++;
        },
      });
      assert.equal(cron.pendingOnceTasks.length, 1);
      await assert.rejects(() => entering, /仍有业务写请求或后台任务正在执行/);
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(runCount, 1);
      assert.equal(cron.pendingOnceTasks.length, 0);
    } finally {
      releaseHold();
      leaveRestoreMaintenance();
    }
  });


  it("进入数据库恢复维护态时直接暂停Cron服务，退出维护后恢复", async () => {
    leaveRestoreMaintenance();
    const cron = new Cron({
      logger: {
        info() {},
        warn() {},
        error() {},
      },
    });
    cron.start();
    try {
      assert.equal(cron.paused, false);
      await enterRestoreMaintenance();
      assert.equal(cron.paused, true);
      leaveRestoreMaintenance();
      assert.equal(cron.paused, false);
    } finally {
      cron.stop();
      leaveRestoreMaintenance();
    }
  });
});
