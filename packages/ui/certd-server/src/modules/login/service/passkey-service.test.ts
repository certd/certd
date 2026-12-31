import assert from "node:assert/strict";
import { logger, securityCache } from "@certd/basic";
import { PasskeyService } from "./passkey-service.js";

function createService(opts: { autoDisable?: boolean } = {}) {
  const service = new PasskeyService();
  service.sysSettingsService = {
    async getPublicSettings() {
      return { passkeyUnusedDisableEnabled: opts.autoDisable !== false } as any;
    },
  } as any;
  service.getRpInfo = async () => {
    return { rpName: "Certd", rpId: "example.com", origin: "https://example.com" };
  };
  (service as any).find = async () => {
    return [{ passkeyId: "cred-1", transports: null, lastActiveAt: Date.now() }];
  };
  service.repository = {
    async findOne(opts: any) {
      if (opts.where.passkeyId !== "cred-1") {
        return null;
      }
      return {
        passkeyId: "cred-1",
        userId: 1,
        publicKey: Buffer.from("public-key").toString("base64"),
        counter: 0,
        transports: null,
        rpId: "example.com",
      };
    },
    async save(entity: any) {
      return entity;
    },
  } as any;
  return service;
}

describe("PasskeyService 默认安全策略", () => {
  it("注册选项和主登录选项默认要求用户验证", async () => {
    const service = createService();
    service.userService = {
      async info() {
        return { nickName: "nick" };
      },
    } as any;

    const registration: any = await service.generateRegistrationOptions(1, "alice", "127.0.0.1", {} as any);
    assert.equal(registration.authenticatorSelection.userVerification, "required");
    // 真实SimpleWebAuthn库会将localDevice映射为platform并生成client-device hint
    assert.equal(registration.authenticatorSelection.authenticatorAttachment, "platform");
    assert.deepEqual(registration.hints, ["client-device"]);
    assert.equal(registration.authenticatorSelection.residentKey, "required");
    assert.equal(registration.authenticatorSelection.requireResidentKey, true);
    assert.deepEqual(
      registration.excludeCredentials.map((item: any) => item.id),
      ["cred-1"]
    );

    const authentication: any = await service.generateAuthenticationOptions({} as any);
    assert.equal(authentication.userVerification, "required");
  });

  it("已有凭证的transports会带入excludeCredentials", async () => {
    const service = createService();
    service.userService = {
      async info() {
        return { nickName: "nick" };
      },
    } as any;
    (service as any).find = async () => [{ passkeyId: "cred-1", transports: '["usb","nfc"]', lastActiveAt: Date.now() }];

    const registration: any = await service.generateRegistrationOptions(1, "alice", "127.0.0.1", {} as any);
    assert.deepEqual(registration.excludeCredentials, [{ id: "cred-1", type: "public-key", transports: ["usb", "nfc"] }]);
  });

  it("认证验证路径统一解析transports", () => {
    const service = createService();
    assert.deepEqual((service as any).parseTransports('["usb","nfc"]'), ["usb", "nfc"]);
    assert.equal((service as any).parseTransports(null), undefined);
    assert.equal((service as any).parseTransports("{bad-json"), undefined);
  });

  it("非法transports不会阻断注册或认证选项", async () => {
    const service = createService();
    service.userService = {
      async info() {
        return { nickName: "nick" };
      },
    } as any;
    (service as any).find = async () => [{ passkeyId: "cred-1", transports: "{bad-json", lastActiveAt: Date.now() }];

    const registration: any = await service.generateRegistrationOptions(1, "alice", "127.0.0.1", {} as any);
    assert.deepEqual(registration.excludeCredentials, [{ id: "cred-1", type: "public-key" }]);

    const authentication: any = await service.generateAuthenticationOptions({} as any, {
      userId: 1,
      purpose: "secretAccess",
      userVerification: "required",
    });
    assert.deepEqual(authentication.allowCredentials, [{ id: "cred-1", type: "public-key" }]);
  });

  it("rpId和origin优先使用站点绑定地址，避免被请求头改写", async () => {
    const service = new PasskeyService();
    service.sysSettingsService = {
      async getSetting() {
        return { bindUrl: "https://cert.example.com:8443/app" };
      },
    } as any;

    const info = await service.getRpInfo({
      headers: { origin: "https://evil.example.net" },
      hostname: "evil.example.net",
    } as any);
    assert.equal(info.rpId, "cert.example.com");
    assert.equal(info.origin, "https://cert.example.com:8443");
  });

  it("注册验证异常日志不输出完整认证材料", async () => {
    const service = createService();
    const originalError = logger.error;
    const logs: string[] = [];
    (logger as any).error = (...args: any[]) => logs.push(args.map(String).join(" "));
    try {
      securityCache.set("passkey:registration:log-safe", 1, { ttl: 60000 });
      await assert.rejects(
        () =>
          service.verifyRegistrationResponse(
            1,
            { id: "cred-log", attestationObject: "SENSITIVE_ATTESTATION", clientDataJSON: "SENSITIVE_CLIENT_DATA" },
            "log-safe",
            {} as any
          ),
        /注册验证失败/
      );
    } finally {
      (logger as any).error = originalError;
    }
    const joined = logs.join("\n");
    assert.equal(joined.includes("SENSITIVE_ATTESTATION"), false);
    assert.equal(joined.includes("SENSITIVE_CLIENT_DATA"), false);
    assert.equal(joined.includes("log-safe"), false);
    assert.equal(joined.includes("cred-log"), true);
  });

  it("未配置站点绑定地址时回退请求来源", async () => {
    const service = new PasskeyService();
    service.sysSettingsService = {
      async getSetting() {
        return { bindUrl: "" };
      },
    } as any;

    const info = await service.getRpInfo({
      headers: { origin: "https://cert.example.com" },
      hostname: "cert.example.com",
    } as any);
    assert.equal(info.rpId, "cert.example.com");
    assert.equal(info.origin, "https://cert.example.com");
  });
});

describe("PasskeyService 活跃时间兼容", () => {
  it("按lastActiveAt、lastUsedAt、registeredAt、createTime优先级取值", () => {
    const service = createService();
    const resolved = (service as any).resolveLastActiveAt({
      lastActiveAt: 1000,
      lastUsedAt: 2000,
      registeredAt: 3000,
      createTime: new Date(4000),
    });
    assert.equal(resolved, 1000);
  });

  it("普通updateTime不会刷新活跃时间", () => {
    const service = createService();
    const old = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const expired = (service as any).isUnusedTooLong({
      updateTime: Date.now(),
      lastActiveAt: null,
      lastUsedAt: null,
      registeredAt: old,
    });
    assert.equal(expired, true);
  });

  it("未来时间视为异常并回退到合法历史时间", () => {
    const service = createService();
    const old = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const future = Date.now() + 60 * 60 * 1000;
    const resolved = (service as any).resolveLastActiveAt({ lastActiveAt: future, lastUsedAt: old });
    assert.equal(resolved, old);
    assert.equal((service as any).isUnusedTooLong({ lastActiveAt: future, lastUsedAt: old }), true);
  });

  it("全部时间非法时fail-closed", () => {
    const service = createService();
    assert.equal((service as any).resolveLastActiveAt({ lastActiveAt: "bad", lastUsedAt: -1, registeredAt: "x" }), null);
    assert.equal((service as any).isUnusedTooLong({ lastActiveAt: "bad", lastUsedAt: -1, registeredAt: "x" }), true);
  });
});

describe("PasskeyService 查看密钥 step-up", () => {
  it("没有启用的凭据时拒绝生成查看密钥的 challenge", async () => {
    const service = createService({ autoDisable: false });
    service.find = async () => [];

    await assert.rejects(
      () => service.generateAuthenticationOptions({}, { userId: 1, purpose: "secretAccess" }),
      /当前账号没有可用 Passkey/
    );

    const login = await service.generateAuthenticationOptions({});
    assert.deepEqual(login.allowCredentials, []);
  });

  it("challenge 绑定用户和用途，用途/用户不匹配或重复使用都会拒绝", async () => {
    const service = createService();
    const options: any = await service.generateAuthenticationOptions({} as any, {
      userId: 1,
      purpose: "secretAccess",
      userVerification: "required",
    });

    assert.equal(options.userVerification, "required");
    assert.equal(options.allowCredentials.length, 1);
    assert.equal(options.allowCredentials[0].id, "cred-1");

    await assert.rejects(
      () =>
        service.verifyAuthenticationResponse({ id: "cred-1" }, options.challenge, {} as any, {
          expectedUserId: 1,
          purpose: "login",
        }),
      /场景不匹配|已过期/
    );

    await assert.rejects(
      () =>
        service.verifyAuthenticationResponse({ id: "cred-1" }, options.challenge, {} as any, {
          expectedUserId: 2,
          purpose: "secretAccess",
        }),
      /用户不匹配/
    );

    // 凭证不存在时，challenge 已在进入第三方验签前被一次性消费
    await assert.rejects(
      () =>
        service.verifyAuthenticationResponse({ id: "missing-cred" }, options.challenge, {} as any, {
          expectedUserId: 1,
          purpose: "secretAccess",
        }),
      /Passkey不存在/
    );

    await assert.rejects(
      () =>
        service.verifyAuthenticationResponse({ id: "cred-1" }, options.challenge, {} as any, {
          expectedUserId: 1,
          purpose: "secretAccess",
        }),
      /已过期/
    );
  });

  it("未生成 challenge 时拒绝", async () => {
    const service = createService();
    await assert.rejects(
      () =>
        service.verifyAuthenticationResponse({ id: "cred-1" }, "challenge-not-exist", {} as any, {
          expectedUserId: 1,
          purpose: "secretAccess",
        }),
      /已过期/
    );
  });
});


describe("PasskeyService challenge 一次性消费与绑定", () => {
  it("同一challenge并发验证最多一个请求能取得challenge", async () => {
    const service = createService();
    const options: any = await service.generateAuthenticationOptions({} as any, {
      userId: 1,
      purpose: "secretAccess",
      userVerification: "required",
    });
    const results = await Promise.allSettled([
      service.verifyAuthenticationResponse({ id: "cred-1" }, options.challenge, {} as any, { expectedUserId: 1, purpose: "secretAccess" }),
      service.verifyAuthenticationResponse({ id: "cred-1" }, options.challenge, {} as any, { expectedUserId: 1, purpose: "secretAccess" }),
    ]);
    const expired = results.filter(item => item.status === "rejected" && /已过期/.test(String(item.reason?.message))).length;
    assert.equal(expired, 1, "同一challenge并发时只能有一个请求消费成功");
  });

  it("同一注册challenge并发消费最多一个请求能继续", async () => {
    const service = createService();
    securityCache.set("passkey:registration:concurrent-reg", 1, { ttl: 60000 });
    const results = await Promise.allSettled([
      service.verifyRegistrationResponse(1, {}, "concurrent-reg", {} as any),
      service.verifyRegistrationResponse(1, {}, "concurrent-reg", {} as any),
    ]);
    const expired = results.filter(item => item.status === "rejected" && /注册验证已过期/.test(String(item.reason?.message))).length;
    assert.equal(expired, 1, "注册challenge只能被一个请求消费");
  });

  it("凭证不属于当前用户时拒绝", async () => {
    const service = createService();
    const options: any = await service.generateAuthenticationOptions({} as any, {
      userId: 2,
      purpose: "secretAccess",
      userVerification: "required",
    });
    await assert.rejects(
      () => service.verifyAuthenticationResponse({ id: "cred-1" }, options.challenge, {} as any, { expectedUserId: 2, purpose: "secretAccess" }),
      /不属于当前用户/
    );
  });

});


describe("PasskeyService 30天未使用停用与激活", () => {
  const DAY = 24 * 60 * 60 * 1000;

  it("列出/生成认证选项前自动停用30天未使用的Passkey", async () => {
    const service = createService();
    const updates: any[] = [];
    (service as any).find = async () => [
      { id: 1, userId: 1, disabled: false, lastUsedAt: Date.now() - 31 * DAY },
      { id: 2, userId: 1, disabled: false, lastUsedAt: Date.now() - 5 * DAY },
    ];
    (service as any).repository.update = async (where: any, set: any) => {
      updates.push({ where, set });
      return { affected: 1 };
    };
    await service.autoDisableExpiredPasskeys(1);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].set.disabled, true);
    assert.equal(updates[0].where.disabled, false, "停用必须带disabled=false条件");
    assert.ok(updates[0].where.lastActiveAt, "停用必须复核最近活跃时间");
  });

  it("关闭自动停用选项时不修改或拒绝旧Passkey", async () => {
    const service = createService({ autoDisable: false });
    const updates: any[] = [];
    const oldPasskey = {
      id: 1,
      userId: 1,
      passkeyId: "cred-1",
      disabled: false,
      lastUsedAt: Date.now() - 31 * 24 * 60 * 60 * 1000,
      publicKey: Buffer.from("invalid-key").toString("base64"),
      counter: 0,
      transports: null,
      rpId: "example.com",
    };
    (service as any).find = async () => [oldPasskey];
    (service.repository as any).findOne = async () => oldPasskey;
    (service.repository as any).update = async (where: any, set: any) => {
      updates.push({ where, set });
      return { affected: 1 };
    };

    await service.autoDisableExpiredPasskeys(1);
    assert.equal(updates.length, 0);

    securityCache.set("passkey:authentication:secretAccess:no-auto-disable", { userId: 1, purpose: "secretAccess" }, { ttl: 60000 });
    await assert.rejects(
      () =>
        service.verifyAuthenticationResponse({ id: "cred-1" }, "no-auto-disable", {} as any, {
          expectedUserId: 1,
          purpose: "secretAccess",
          requireUserVerification: true,
        }),
      (e: any) => !/30天|已停用/.test(String(e?.message))
    );
  });

  it("非法lastActiveAt仍会按原始值条件停用", async () => {
    const service = createService();
    const updates: any[] = [];
    (service as any).find = async () => [{ id: 1, userId: 1, disabled: false, lastActiveAt: "bad-time", registeredAt: Date.now() - 31 * DAY }];
    (service as any).repository.update = async (where: any, set: any) => {
      updates.push({ where, set });
      return { affected: 1 };
    };
    await service.autoDisableExpiredPasskeys(1);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].where.lastActiveAt, "bad-time");
    assert.equal(updates[0].set.disabled, true);
  });

  it("停用的Passkey不能用于认证", async () => {
    const service = createService();
    (service.repository as any).findOne = async () => ({
      id: 1,
      passkeyId: "cred-1",
      userId: 1,
      disabled: true,
      publicKey: Buffer.from("key").toString("base64"),
      counter: 0,
      transports: null,
      rpId: "example.com",
    });
    securityCache.set("passkey:authentication:secretAccess:disabled-passkey", { userId: 1, purpose: "secretAccess" }, { ttl: 60000 });
    await assert.rejects(
      () =>
        service.verifyAuthenticationResponse({ id: "cred-1" }, "disabled-passkey", {} as any, {
          expectedUserId: 1,
          purpose: "secretAccess",
          requireUserVerification: true,
        }),
      /已停用/
    );
  });

  it("超过30天未使用在认证时自动停用", async () => {
    const service = createService();
    let disabled = false;
    (service.repository as any).findOne = async () => ({
      id: 1,
      passkeyId: "cred-1",
      userId: 1,
      disabled: false,
      lastUsedAt: Date.now() - 31 * 24 * 60 * 60 * 1000,
      publicKey: Buffer.from("key").toString("base64"),
      counter: 0,
      transports: null,
      rpId: "example.com",
    });
    (service.repository as any).update = async () => {
      disabled = true;
      return { affected: 1 } as any;
    };
    securityCache.set("passkey:authentication:secretAccess:expired-passkey", { userId: 1, purpose: "secretAccess" }, { ttl: 60000 });
    await assert.rejects(
      () =>
        service.verifyAuthenticationResponse({ id: "cred-1" }, "expired-passkey", {} as any, {
          expectedUserId: 1,
          purpose: "secretAccess",
          requireUserVerification: true,
        }),
      /30天/
    );
    assert.equal(disabled, true);
  });

  it("TOTP验证后可重新激活Passkey，且不伪装成最近认证时间", async () => {
    const service = createService();
    let where: any;
    let updated: any;
    (service.repository as any).update = async (w: any, set: any) => {
      where = w;
      updated = set;
      return { affected: 1 } as any;
    };
    await service.reactivatePasskey(9, 5);
    assert.deepEqual({ id: where.id, userId: where.userId, disabled: where.disabled }, { id: 5, userId: 9, disabled: true });
    assert.equal(updated.disabled, false);
    assert.equal(updated.lastUsedAt, undefined);
    assert.ok(updated.lastActiveAt > 0);
  });

  it("重新激活目标不存在或非停用状态时拒绝", async () => {
    const service = createService();
    (service.repository as any).update = async () => ({ affected: 0 });
    await assert.rejects(() => service.reactivatePasskey(9, 5), /不存在或当前状态不可激活/);
  });

  it("认证成功使用字段级条件更新，不覆盖disabled", async () => {
    const service = createService();
    let captured: any;
    (service.repository as any).update = async (where: any, set: any) => {
      captured = { where, set };
      return { affected: 1 };
    };
    await (service as any).markAuthenticationSuccess({ id: 7, rpId: "example.com" }, 3, "example.com");
    assert.deepEqual(captured.where, { id: 7, disabled: false });
    assert.equal("disabled" in captured.set, false);
    assert.ok(captured.set.lastUsedAt > 0);
    assert.ok(captured.set.lastActiveAt > 0);
  });

  it("认证成功与并发停用冲突时fail-closed", async () => {
    const service = createService();
    (service.repository as any).update = async () => ({ affected: 0 });
    await assert.rejects(() => (service as any).markAuthenticationSuccess({ id: 7, rpId: "example.com" }, 3, "example.com"), /已停用/);
  });

  it("并发认证时较低counter不能覆盖较高counter", async () => {
    const service = createService();
    const row: any = { id: 7, counter: 5, disabled: false, rpId: "example.com" };
    (service.repository as any).update = async (where: any, set: any) => {
      if (where.id !== row.id || where.disabled !== false || where.counter !== row.counter) {
        return { affected: 0 };
      }
      Object.assign(row, set);
      return { affected: 1 };
    };
    const credential = { id: 7, rpId: "example.com", counter: 5 };
    await (service as any).markAuthenticationSuccess(credential, 7, "example.com");
    assert.equal(row.counter, 7);

    await assert.rejects(() => (service as any).markAuthenticationSuccess(credential, 6, "example.com"), /认证状态已变化|已停用/);
    assert.equal(row.counter, 7, "失败请求不能把counter写回较低值");
  });

  it("并发认证不会造成counter错误倒退", async () => {
    const service = createService();
    const row: any = { id: 7, counter: 5, disabled: false, rpId: "example.com" };
    (service.repository as any).update = async (where: any, set: any) => {
      await Promise.resolve();
      if (where.id !== row.id || where.disabled !== false || where.counter !== row.counter) {
        return { affected: 0 };
      }
      Object.assign(row, set);
      return { affected: 1 };
    };
    const credential = { id: 7, rpId: "example.com", counter: 5 };
    const results = await Promise.allSettled([
      (service as any).markAuthenticationSuccess(credential, 7, "example.com"),
      (service as any).markAuthenticationSuccess(credential, 6, "example.com"),
    ]);
    assert.equal(row.counter >= 6, true);
    assert.equal(results.filter(item => item.status === "fulfilled").length, 1);
  });

  it("自动停用与认证成功并发时最终状态一致", async () => {
    const service = createService();
    const oldAt = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const row: any = { id: 1, userId: 1, disabled: false, lastActiveAt: oldAt, lastUsedAt: oldAt };
    (service as any).find = async () => [{ ...row }];
    (service.repository as any).update = async (where: any, set: any) => {
      await Promise.resolve();
      if (where.id !== row.id || where.disabled !== row.disabled) {
        return { affected: 0 };
      }
      if (where.lastActiveAt !== undefined && where.lastActiveAt !== row.lastActiveAt) {
        return { affected: 0 };
      }
      Object.assign(row, set);
      return { affected: 1 };
    };
    const results = await Promise.allSettled([service.autoDisableExpiredPasskeys(1), (service as any).markAuthenticationSuccess({ id: 1, rpId: "example.com" }, 2, "example.com")]);
    if (row.disabled) {
      assert.equal(results[1].status, "rejected", "停用胜出时认证必须fail-closed");
    } else {
      assert.ok(row.lastActiveAt > oldAt, "认证胜出时生命周期时间必须推进");
      assert.equal(results[0].status, "fulfilled");
    }
  });

  it("自动停用与重新激活并发时不会产生错误状态", async () => {
    const service = createService();
    const oldAt = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const row: any = { id: 1, userId: 1, disabled: true, lastActiveAt: oldAt };
    (service as any).find = async ({ where }: any) => {
      if (where.disabled === false && row.disabled === false) {
        return [{ ...row }];
      }
      return [];
    };
    (service.repository as any).update = async (where: any, set: any) => {
      if (where.id !== row.id || (where.disabled !== undefined && where.disabled !== row.disabled)) {
        return { affected: 0 };
      }
      Object.assign(row, set);
      return { affected: 1 };
    };
    await Promise.all([service.autoDisableExpiredPasskeys(1), service.reactivatePasskey(1, 1)]);
    assert.equal(row.disabled, false, "重新激活后的Passkey不应被自动停用为错误状态");
    assert.ok(row.lastActiveAt > oldAt);
  });

  it("重新激活后不再因停用状态被拒绝（后续WebAuthn校验继续）", async () => {
    const service = createService();
    let disabled = true;
    (service.repository as any).update = async (_where: any, set: any) => {
      if (set.disabled === false) {
        disabled = false;
      }
      return { affected: 1 };
    };
    await service.reactivatePasskey(1, 5);
    assert.equal(disabled, false);
    (service.repository as any).findOne = async () => ({
      id: 5,
      passkeyId: "cred-1",
      userId: 1,
      disabled: false,
      lastActiveAt: Date.now(),
      publicKey: Buffer.from("invalid-key").toString("base64"),
      counter: 0,
      transports: null,
      rpId: "example.com",
    });
    securityCache.set("passkey:authentication:secretAccess:reactivated", { userId: 1, purpose: "secretAccess" }, { ttl: 60000 });
    await assert.rejects(
      () =>
        service.verifyAuthenticationResponse({ id: "cred-1" }, "reactivated", {} as any, {
          expectedUserId: 1,
          purpose: "secretAccess",
          requireUserVerification: true,
        }),
      (e: any) => !/已停用|30天/.test(String(e?.message))
    );
  });

  it("注册时保存认证器transports", async () => {
    const service = createService();
    (service as any).verifyRegistrationResponse = async () => ({
      credentialId: "cred-transports",
      credentialPublicKey: new Uint8Array(),
      counter: 0,
      transports: ["usb", "nfc"],
    });
    (service as any).getRpInfo = async () => ({ rpId: "example.com" });
    (service.repository as any).findOne = async () => null;
    let added: any;
    (service as any).add = async (entity: any) => {
      added = entity;
      return entity;
    };
    await service.registerPasskey(1, {}, "ch", "phone", {} as any);
    assert.equal(added.transports, JSON.stringify(["usb", "nfc"]));
  });

  it("并发唯一索引冲突时提示已注册且不产生不完整记录", async () => {
    const service = createService();
    (service as any).verifyRegistrationResponse = async () => ({ credentialId: "cred-race", credentialPublicKey: new Uint8Array(), counter: 0 });
    (service as any).getRpInfo = async () => ({ rpId: "example.com" });
    (service.repository as any).findOne = async () => null;
    (service as any).add = async () => {
      throw new Error("UNIQUE constraint failed: sys_passkey.passkey_id");
    };
    await assert.rejects(() => service.registerPasskey(1, {}, "ch", "phone", {} as any), /已注册/);
  });

  it("重复注册同一credential时拒绝", async () => {
    const service = createService();
    (service as any).verifyRegistrationResponse = async () => ({ credentialId: "cred-1", credentialPublicKey: new Uint8Array(), counter: 0 });
    (service as any).getRpInfo = async () => ({ rpId: "example.com" });
    (service.repository as any).findOne = async () => ({ id: 1, passkeyId: "cred-1" });
    await assert.rejects(() => service.registerPasskey(1, {}, "ch", "phone", {} as any), /已注册/);
  });
});
