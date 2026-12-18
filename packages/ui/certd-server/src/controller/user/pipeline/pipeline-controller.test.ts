import assert from "node:assert/strict";
import { PipelineController } from "./pipeline-controller.js";

describe("PipelineController.batchTransfer", () => {
  it("checks write permission for the target and forwards the source project", async () => {
    const controller = new PipelineController();
    const permissionChecks: unknown[][] = [];
    let transferArgs: unknown[] = [];
    controller.getProjectUserIdWrite = async () => ({ projectId: 5, userId: -1 });
    controller.getUserId = () => 7;
    controller.checkProjectPermission = async (...args: unknown[]) => {
      permissionChecks.push(args);
    };
    controller.service = {
      async batchTransfer(...args: unknown[]) {
        transferArgs = args;
        return 1;
      },
    } as any;
    controller.auditLog = () => {};
    controller.ok = () => ({ success: true } as any);

    await controller.batchTransfer([42], 9);

    assert.deepEqual(permissionChecks, [[7, 9, "write"]]);
    assert.deepEqual(transferArgs, [[42], 5, 9]);
  });

  it("does not transfer pipelines when the target project is not writable", async () => {
    const controller = new PipelineController();
    let transferCalled = false;
    controller.getProjectUserIdWrite = async () => ({ projectId: 5, userId: -1 });
    controller.getUserId = () => 7;
    controller.checkProjectPermission = async () => {
      throw new Error("write denied");
    };
    controller.service = {
      async batchTransfer() {
        transferCalled = true;
        return 1;
      },
    } as any;

    await assert.rejects(() => controller.batchTransfer([42], 9), /write denied/);
    assert.equal(transferCalled, false);
  });
});
