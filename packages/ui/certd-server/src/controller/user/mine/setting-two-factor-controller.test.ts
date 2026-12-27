import assert from "node:assert/strict";
import esmock from "esmock";
import { UserTwoFactorSetting } from "../../../modules/mine/service/models.js";

describe("UserTwoFactorSettingController", () => {
  it("requires the current password and TOTP code when disabling the authenticator", async () => {
    const { UserTwoFactorSettingController } = await esmock("./setting-two-factor-controller.js", {
      "@certd/plus-core": { isPlus: () => true },
    });
    const controller = new UserTwoFactorSettingController();
    controller.getUserId = () => 7;
    const calls: unknown[] = [];
    Object.assign(controller, {
      twoFactorService: {
        async verifyPassword(userId: number, password: string) {
          calls.push([userId, password]);
          if (password !== "correct") {
            throw new Error("登录密码错误");
          }
        },
        async verifyAuthenticatorCode(userId: number, verifyCode: string) {
          calls.push(["totp", userId, verifyCode]);
          if (verifyCode !== "123456") {
            throw new Error("验证码错误");
          }
        },
        async offAuthenticator(userId: number) {
          calls.push(userId);
        },
      },
      auditLog() {},
      ok() {},
    });

    await assert.rejects(() => controller.authenticatorOff({ password: "wrong", verifyCode: "123456" }), /登录密码错误/);
    await assert.rejects(() => controller.authenticatorOff({ password: "correct", verifyCode: "bad" }), /验证码错误/);
    await controller.authenticatorOff({ password: "correct", verifyCode: "123456" });
    assert.deepEqual(calls, [[7, "wrong"], [7, "correct"], ["totp", 7, "bad"], [7, "correct"], ["totp", 7, "123456"], 7]);
  });

  it("does not return the TOTP secret from the settings endpoint", async () => {
    const { UserTwoFactorSettingController } = await esmock("./setting-two-factor-controller.js", {
      "@certd/plus-core": { isPlus: () => true },
    });
    const controller = new UserTwoFactorSettingController();
    controller.getUserId = () => 7;
    controller.service = {
      async getSetting() {
        return {
          loginEnabled: true,
          authenticator: { enabled: true, verified: true, secret: "private-totp-secret" },
        };
      },
    } as any;
    controller.ok = value => value as any;

    const result = await controller.get();

    assert.deepEqual(result, {
      loginEnabled: true,
      authenticator: { enabled: true, verified: true },
    });
  });

  it("rejects attempts to overwrite protected authenticator fields", async () => {
    const { UserTwoFactorSettingController } = await esmock("./setting-two-factor-controller.js", {
      "@certd/plus-core": { isPlus: () => true },
    });
    const controller = new UserTwoFactorSettingController();
    let saveCalled = false;
    controller.getUserId = () => 7;
    controller.service = {
      async getSetting() {
        return new UserTwoFactorSetting();
      },
      async saveSetting() {
        saveCalled = true;
      },
    } as any;
    controller.twoFactorService = {} as any;

    await assert.rejects(() => controller.save({ authenticator: { secret: "attacker-secret", enabled: false } }), /不允许修改/);
    assert.equal(saveCalled, false);
  });

  it("forwards password and current TOTP proof when requesting a rebind QR code", async () => {
    const { UserTwoFactorSettingController } = await esmock("./setting-two-factor-controller.js", {
      "@certd/plus-core": { isPlus: () => true },
    });
    const controller = new UserTwoFactorSettingController();
    let request: unknown[] = [];
    controller.getUserId = () => 7;
    controller.twoFactorService = {
      async getAuthenticatorQrCode(...args: unknown[]) {
        request = args;
        return { qrcode: "qr", link: "link", secret: "new-secret" };
      },
    } as any;
    controller.ok = value => value as any;

    const result = await controller.authenticatorQrcode({ password: "password", verifyCode: "123456" });

    assert.deepEqual(request, [7, { password: "password", verifyCode: "123456" }]);
    assert.deepEqual(result, { qrcode: "qr", link: "link", secret: "new-secret" });
  });
});
