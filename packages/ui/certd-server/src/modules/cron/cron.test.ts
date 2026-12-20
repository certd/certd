import assert from "node:assert/strict";
import { Cron } from "./cron.js";
import { enterRestoreMaintenance, leaveRestoreMaintenance } from "../db/backup/maintenance.js";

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
});
