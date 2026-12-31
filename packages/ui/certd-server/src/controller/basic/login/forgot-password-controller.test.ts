import assert from "node:assert/strict";
import { cache } from "@certd/basic";
import { getSchema } from "@midwayjs/validate";
import { ForgotPasswordReq } from "../../../modules/login/dto/forgot-password.js";
import { CodeService } from "../../../modules/basic/service/code-service.js";
import { UserService } from "../../../modules/sys/authority/service/user-service.js";
import { UserEntity } from "../../../modules/sys/authority/entity/user.js";
import { ForgotPasswordController } from "./forgot-password-controller.js";

describe("ForgotPasswordController 身份校验", () => {
  const validRequest = {
    type: "mobile" as const,
    input: "13900000009",
    phoneCode: "86",
    validateCode: "314159",
    password: "new-password",
    confirmPassword: "new-password",
  };

  it("DTO 在默认转换选项下也拒绝数字和对象字段", () => {
    const schema = getSchema(ForgotPasswordReq);
    for (const fields of [{ input: 13900000009 }, { phoneCode: 86 }, { validateCode: 314159 }, { password: 123456 }, { input: {} }]) {
      assert.ok(schema.validate({ ...validRequest, ...fields }).error);
    }
  });

  it("空请求体被拒绝", () => {
    assert.throws(() => ForgotPasswordReq.validate(undefined));
    assert.throws(() => ForgotPasswordReq.validate(null));
  });

  function createController(enabled = true) {
    const controller = new ForgotPasswordController();
    controller.sysSettingsService = {
      getPublicSettings: async () => ({ selfServicePasswordRetrievalEnabled: enabled }),
    } as unknown as ForgotPasswordController["sysSettingsService"];
    controller.codeService = new CodeService();
    controller.userService = new UserService();
    controller.loginService = { clearCacheOnSuccess: () => {} } as unknown as ForgotPasswordController["loginService"];
    controller.auditLog = () => {};
    return controller;
  }

  for (const fields of [{ input: undefined }, { input: null }, { input: " " }, { validateCode: "" }, { phoneCode: "86:13900000009" }, { confirmPassword: "different" }]) {
    it(`非法参数在消费验证码前被拒绝 ${JSON.stringify(fields)}`, async () => {
      const controller = createController();
      let checked = false;
      let reset = false;
      controller.codeService.checkSmsCode = async () => {
        checked = true;
        return true;
      };
      controller.userService.forgotPassword = async () => {
        reset = true;
        return { id: 1 } as UserEntity;
      };
      const request = { ...validRequest, ...fields } as unknown as Parameters<ForgotPasswordController["forgotPassword"]>[0];
      await assert.rejects(controller.forgotPassword(request));
      assert.equal(checked, false);
      assert.equal(reset, false);
    });
  }

  for (const type of ["mobile", "email"] as const) {
    it(`${type} 验证码仅重置对应账号，且禁止重复使用`, async () => {
      const controller = createController();
      let input = validRequest.input;
      let key = controller.codeService.buildSmsCodeKey("86", input, "forgotPassword");
      if (type === "email") {
        input = "user@example.com";
        key = controller.codeService.buildEmailCodeKey(input, "forgotPassword");
      }
      cache.set(key, validRequest.validateCode);
      controller.userService.findOne = async query => {
        if (type === "mobile") {
          assert.deepEqual(query, { mobile: input, phoneCode: "86" });
        } else {
          assert.deepEqual(query, { email: input });
        }
        return { id: 17, username: "user" } as UserEntity;
      };
      const resetIds: number[] = [];
      controller.userService.resetPassword = async id => {
        resetIds.push(id);
      };
      try {
        const request = { ...validRequest, type, input };
        await controller.forgotPassword(request);
        assert.deepEqual(resetIds, [17]);
        await assert.rejects(controller.forgotPassword(request), /验证码错误/);
        assert.deepEqual(resetIds, [17]);
      } finally {
        cache.delete(key);
        cache.delete(key + ":err_num");
      }
    });
  }

  it("关闭自助找回时拒绝请求", async () => {
    await assert.rejects(createController(false).forgotPassword(validRequest), /暂未开启自助找回/);
  });
});
