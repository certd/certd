import assert from "node:assert/strict";
import { BasicSettingsController } from "./settings-controller.js";

function createController(usable: boolean) {
  const controller: any = new BasicSettingsController();
  controller.registerInviteService = {
    assertRateLimit() {},
    async cleanupInvalid() {},
    async findUsableByToken() {
      return usable ? { id: 1 } : null;
    },
  };
  return controller;
}

describe("BasicSettingsController registerStatus", () => {
  it("开放注册直接可用", async () => {
    const controller = createController(false);
    const status = await controller.getRegisterStatus({ registerMode: "open", usernameRegisterEnabled: true, emailRegisterEnabled: true });
    assert.equal(status.mode, "open");
    assert.equal(status.canRegister, true);
    assert.equal(status.methods.email, true);
  });

  it("受邀注册仅在 token 可用时开放", async () => {
    const controller = createController(true);
    const usable = await controller.getRegisterStatus({ registerMode: "invite", usernameRegisterEnabled: true }, "token");
    assert.equal(usable.mode, "invite");
    assert.equal(usable.canRegister, true);

    const invalidController = createController(false);
    const invalid = await invalidController.getRegisterStatus({ registerMode: "invite" }, "bad-token");
    assert.equal(invalid.mode, "invite");
    assert.equal(invalid.canRegister, false);
    assert.deepEqual(invalid.methods, { username: false, email: false, mobile: false });
  });

  it("关闭注册返回不可用", async () => {
    const controller = createController(true);
    const status = await controller.getRegisterStatus({ registerMode: "closed" }, "token");
    assert.equal(status.mode, "closed");
    assert.equal(status.canRegister, false);
  });
});
