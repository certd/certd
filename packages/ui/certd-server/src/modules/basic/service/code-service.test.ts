import assert from "node:assert/strict";
import { cache } from "@certd/basic";
import esmock from "esmock";
import type { ISmsService } from "../sms/api.js";
import { CodeService } from "./code-service.js";

describe("CodeService 短信验证码身份绑定", () => {
  it("发送与校验使用相同身份，验证码校验后删除", async () => {
    let delivered: Parameters<ISmsService["sendSmsCode"]>[0] | undefined;
    const sender: ISmsService = {
      setCtx: async () => {},
      sendSmsCode: async opts => {
        delivered = opts;
      },
    };
    const module: typeof import("./code-service.js") = await esmock("./code-service.js", {
      "../sms/factory.js": { SmsServiceFactory: { createSmsService: async () => sender } },
    });
    const service = new module.CodeService();
    service.sysSettingsService = {
      getPrivateSettings: async () => ({ sms: { type: "aliyun", config: { accessId: "test" } } }),
    } as unknown as CodeService["sysSettingsService"];
    const key = service.buildSmsCodeKey("86", "13900000009", "forgotPassword");
    try {
      const code = await service.sendSmsCode("86", "13900000009", { verificationType: "forgotPassword" });
      assert.deepEqual(delivered, { phoneCode: "86", mobile: "13900000009", code });
      assert.equal(await service.checkSmsCode({ phoneCode: "86", mobile: "13900000009", smsCode: code, verificationType: "forgotPassword", throwError: true }), true);
      assert.equal(cache.get(key), undefined);
    } finally {
      cache.delete(key);
    }
  });

  it("使用保留字段边界的结构化缓存键", () => {
    const service = new CodeService();
    assert.equal(service.buildSmsCodeKey("86", "13900000009", "forgotPassword"), JSON.stringify(["sms", "forgotPassword", "86", "13900000009"]));
    assert.equal(service.buildSmsCodeKey("86", "13900000009"), JSON.stringify(["sms", "", "86", "13900000009"]));
  });

  for (const value of [undefined, null, "", " ", 86, {}, "86:13900000009"]) {
    it(`拒绝非法区号 ${JSON.stringify(value)}`, () => {
      const service = new CodeService();
      assert.throws(() => service.buildSmsCodeKey(value as string, "13900000009", "forgotPassword"));
    });
  }

  for (const value of [undefined, null, "", " ", 13900000009, {}, "139:00000009"]) {
    it(`拒绝非法手机号 ${JSON.stringify(value)}`, () => {
      const service = new CodeService();
      assert.throws(() => service.buildSmsCodeKey("86", value as string, "forgotPassword"));
    });
  }

  it("校验发送参数后才读取短信配置", async () => {
    const service = new CodeService();
    let settingsRead = false;
    service.sysSettingsService = {
      getPrivateSettings: async () => {
        settingsRead = true;
        throw new Error("不应读取短信配置");
      },
    } as unknown as CodeService["sysSettingsService"];
    await assert.rejects(service.sendSmsCode("86:13900000009", "13900000009"));
    assert.equal(settingsRead, false);
  });

  it("旧格式短信缓存键不再参与校验", async () => {
    const service = new CodeService();
    const key = "sms:forgotPassword:86:13900000009";
    cache.set(key, "314159");
    try {
      await assert.rejects(service.checkSmsCode({ phoneCode: "86", mobile: "13900000009", smsCode: "314159", verificationType: "forgotPassword", throwError: true }));
    } finally {
      cache.delete(key);
    }
  });

  it("空验证码按调用者要求返回 false 或抛错", async () => {
    const service = new CodeService();
    const opts = { phoneCode: "86", mobile: "13900000009", verificationType: "forgotPassword", smsCode: " ", throwError: false };
    assert.equal(await service.checkSmsCode(opts), false);
    await assert.rejects(service.checkSmsCode({ ...opts, throwError: true }), /手机验证码错误/);
  });

  for (const value of [null, "", " ", 123, "forgotPassword:86"]) {
    it(`拒绝非法验证码用途 ${JSON.stringify(value)}`, () => {
      const service = new CodeService();
      assert.throws(() => service.buildSmsCodeKey("86", "13900000009", value as string));
    });
  }

  it("验证码绑定区号、手机号和用途，成功后只能消费一次", async () => {
    const service = new CodeService();
    const opts = { phoneCode: "86", mobile: "13900000009", verificationType: "forgotPassword", smsCode: "314159", throwError: true };
    const key = service.buildSmsCodeKey(opts.phoneCode, opts.mobile, opts.verificationType);
    cache.set(key, opts.smsCode);
    try {
      await assert.rejects(service.checkSmsCode({ ...opts, phoneCode: "1" }));
      await assert.rejects(service.checkSmsCode({ ...opts, mobile: "13900000008" }));
      await assert.rejects(service.checkSmsCode({ ...opts, verificationType: "bindMobile" }));
      await assert.rejects(service.checkSmsCode({ ...opts, smsCode: "wrong" }));
      assert.equal(await service.checkSmsCode(opts), true);
      await assert.rejects(service.checkSmsCode(opts));
    } finally {
      cache.delete(key);
      cache.delete(key + ":err_num");
    }
  });
});

describe("CodeService validation values", () => {
  it("consumes a validation value only when its state matches", () => {
    const service = new CodeService();
    const code = service.setValidationValue({ state: "expected", userId: 7 });

    assert.equal(
      service.consumeValidationValue(code, value => value.state === "other"),
      undefined
    );
    assert.deepEqual(service.getValidationValue(code), { state: "expected", userId: 7 });
    assert.deepEqual(
      service.consumeValidationValue(code, value => value.state === "expected"),
      { state: "expected", userId: 7 }
    );
    assert.equal(service.getValidationValue(code), undefined);
    assert.equal(service.consumeValidationValue(code), undefined);
  });
});
