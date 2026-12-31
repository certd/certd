import assert from "node:assert/strict";
import esmock from "esmock";
import type { BaseController } from "./base-controller.js";

describe("企业密钥项目上下文", () => {
  it("控制器使用认证后的项目执行权限检查", async () => {
    const { BaseController: Controller } = await esmock("./base-controller.js", {
      "./mode.js": { isEnterprise: () => true },
    });
    const controller: BaseController = new Controller();
    controller.ctx = {
      user: { id: -1 },
      openKey: { projectId: 10 },
      headers: { "project-id": "20" },
    } as unknown as BaseController["ctx"];
    const checked: number[] = [];
    controller.checkProjectPermission = async (userId, projectId) => {
      checked.push(projectId);
    };
    assert.equal(await controller.getProjectId("read"), 10);
    assert.deepEqual(checked, [10]);
  });
});
