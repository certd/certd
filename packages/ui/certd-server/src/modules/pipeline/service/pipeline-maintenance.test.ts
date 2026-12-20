import assert from "node:assert/strict";
import esmock from "esmock";
import { PipelineService } from "./pipeline-service.js";
import { enterRestoreMaintenance, leaveRestoreMaintenance, restoreMaintenance } from "../../db/backup/maintenance.js";

describe("PipelineService 数据库恢复维护计数", () => {
  async function waitTicks(count = 3) {
    for (let i = 0; i < count; i++) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }

  it("wait=false 时后台任务结束前保持维护计数，结束后可进入恢复", async () => {
    leaveRestoreMaintenance();
    const service: any = new PipelineService();
    let finishBackground: (() => void) | null = null;
    service.runInternal = async (_req: any, tracker: any) => {
      tracker.transferred = true;
      const background = new Promise<void>(resolve => {
        finishBackground = () => {
          tracker.release();
          resolve();
        };
      });
      void background;
      return { pipelineId: 1, triggerType: "user", historyId: 1 };
    };
    await service.run({ id: 1, wait: false });
    await waitTicks();
    assert.equal(restoreMaintenance.getActiveCounts().backgroundTasks, 1);
    await assert.rejects(() => enterRestoreMaintenance(20), /仍有业务写请求或后台任务正在执行/);
    finishBackground!();
    await waitTicks();
    assert.equal(restoreMaintenance.getActiveCounts().backgroundTasks, 0);
    await enterRestoreMaintenance(1000);
    leaveRestoreMaintenance();
  });

  it("wait=true 时执行完成前保持计数，异常退出也会释放", async () => {
    leaveRestoreMaintenance();
    const service: any = new PipelineService();
    let finish: (() => void) | null = null;
    service.runInternal = async (_req: any, tracker: any) => {
      await new Promise<void>(resolve => {
        finish = () => {
          tracker.release();
          resolve();
        };
      });
    };
    const running = service.run({ id: 2, wait: true });
    await waitTicks();
    assert.equal(restoreMaintenance.getActiveCounts().backgroundTasks, 1);
    finish!();
    await running;
    assert.equal(restoreMaintenance.getActiveCounts().backgroundTasks, 0);

    service.runInternal = async () => {
      throw new Error("boom");
    };
    await assert.rejects(() => service.run({ id: 3, wait: true }), /boom/);
    assert.equal(restoreMaintenance.getActiveCounts().backgroundTasks, 0);
  });

  it("真实wait=false内部执行路径在后台Executor完成前保持维护计数", async () => {
    leaveRestoreMaintenance();
    let finishExecution: (() => void) | null = null;
    let startExecution: (() => void) | null = null;
    const started = new Promise<void>(resolve => {
      startExecution = resolve;
    });
    const completed = new Promise<void>(resolve => {
      finishExecution = resolve;
    });
    const { PipelineService: MockedPipelineService } = await esmock("./pipeline-service.js", {
      "@certd/plus-core": { isComm: () => false },
      "@certd/pipeline": {
        Executor: class {
          async init() {}
          clearLastStatus() {}
          async run() {
            startExecution?.();
            await completed;
          }
        },
      },
    });
    const service: any = new MockedPipelineService();
    service.info = async () => ({ id: 42, content: JSON.stringify({ stages: [{ id: "stage1", tasks: [] }] }) });
    service.beforeCheck = async () => ({});
    service.historyService = { start: async () => 12 };
    service.userSettingsService = { incrementStatistic: async () => {} };
    service.taskServiceBuilder = { create: () => ({ get: async () => ({}) }) };
    service.certdConfig = { fileRootDir: "unused" };
    const result = await service.run({ id: 42, wait: false });
    assert.deepEqual(result, { pipelineId: 42, triggerType: "user", historyId: 12 });
    await started;
    assert.equal(restoreMaintenance.getActiveCounts().backgroundTasks, 1);
    await assert.rejects(() => enterRestoreMaintenance(20), /仍有业务写请求或后台任务正在执行/);
    finishExecution!();
    await waitTicks(5);
    assert.equal(restoreMaintenance.getActiveCounts().backgroundTasks, 0);
    await enterRestoreMaintenance(1000);
    leaveRestoreMaintenance();
  });

  it("多个后台流水线全部结束前不能进入恢复", async () => {
    leaveRestoreMaintenance();
    const service: any = new PipelineService();
    const finishes: Array<() => void> = [];
    service.runInternal = async (_req: any, tracker: any) => {
      tracker.transferred = true;
      finishes.push(() => tracker.release());
      return {};
    };
    await service.run({ id: 11, wait: false });
    await service.run({ id: 12, wait: false });
    assert.equal(restoreMaintenance.getActiveCounts().backgroundTasks, 2);
    finishes[0]();
    assert.equal(restoreMaintenance.getActiveCounts().backgroundTasks, 1);
    await assert.rejects(() => enterRestoreMaintenance(20), /仍有业务写请求或后台任务正在执行/);
    finishes[1]();
    assert.equal(restoreMaintenance.getActiveCounts().backgroundTasks, 0);
    await enterRestoreMaintenance(1000);
    leaveRestoreMaintenance();
  });
});
