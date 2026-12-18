import assert from "node:assert/strict";
import { UserTwoFactorSettingController } from "./setting-two-factor-controller.js";

describe("关闭 2FA 设置", () => {
  it("关闭验证器时必须验证当前密码和TOTP验证码", async () => {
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
});
