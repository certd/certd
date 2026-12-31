import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import esmock from "esmock";
import { LoginService } from "./login-service.js";
import { cache, securityCache } from "@certd/basic";
import { AdminNotificationService } from "../../pipeline/service/admin-notification-service.js";

function createLoginService() {
  const service = new LoginService();
  const calls: any = {
    register: [],
    bindInvitee: [],
    withTx: [],
  };
  const txManager = { tx: true };
  const newUser = { id: 1001, username: "new_user" };
  service.userService = {
    async register(type: string, user: any, withTx?: any) {
      calls.register.push({ type, user, withTx });
      user.id = newUser.id;
      if (withTx) {
        await withTx(txManager);
      }
      return newUser;
    },
  } as any;
  service.inviteService = {
    async bindInvitee(ctx: any, req: any) {
      calls.bindInvitee.push({ ctx, req });
      return { id: 1 };
    },
  } as any;
  return { service, calls, newUser, txManager };
}

describe("LoginService.register", () => {
  it("registers user and binds invite code after user creation", async () => {
    const { service, calls, newUser } = createLoginService();
    const registerUser = { username: "alice" } as any;

    const result = await service.register("username", registerUser, "ABC123");

    assert.equal(result, newUser);
    assert.equal(calls.register.length, 1);
    assert.equal(calls.register[0].type, "username");
    assert.equal(calls.register[0].user, registerUser);
    assert.equal(calls.bindInvitee.length, 1);
    assert.deepEqual(calls.bindInvitee[0].ctx, {});
    assert.deepEqual(calls.bindInvitee[0].req, {
      inviteeUserId: newUser.id,
      inviteCode: "ABC123",
    });
  });

  it("keeps registration successful when invite binding fails", async () => {
    const { service, calls, newUser } = createLoginService();
    service.inviteService = {
      async bindInvitee(ctx: any, req: any) {
        calls.bindInvitee.push({ ctx, req });
        throw new Error("invalid invite code");
      },
    } as any;

    const result = await service.register("username", { username: "alice" } as any, "BADCODE");

    assert.equal(result, newUser);
    assert.equal(calls.register.length, 1);
    assert.equal(calls.bindInvitee.length, 1);
  });

  it("keeps original registration transaction callback", async () => {
    const { service, calls, txManager } = createLoginService();

    await service.register("username", { username: "alice" } as any, "", async tx => {
      calls.withTx.push(tx);
    });

    assert.equal(calls.withTx.length, 1);
    assert.equal(calls.withTx[0], txManager);
    assert.equal(calls.bindInvitee.length, 0);
  });
});

describe("用户名风险识别", () => {
  function createRiskService(username = "test_ProBe_user") {
    const service = createPasswordLoginService(false);
    const user = { id: 1001, username, status: 1 };
    const records: Record<string, unknown>[] = [];
    const notifications: { options: any; userId: number }[] = [];
    Object.assign(service, { ctx: { ip: "192.0.2.81", path: "/api/register" } });
    service.userService = {
      register: async () => user,
      getAdmins: async () => [{ id: 1, email: "admin@example.invalid" }],
    } as any;
    service.riskRecordService = { add: async (record: Record<string, unknown>) => records.push(record) } as any;
    service.notificationService = {
      getBindUrl: async () => "https://example.invalid/#/sys/security/monitor",
      send: async (options: any, userId: number) => notifications.push({ options, userId }),
    };
    service.adminNotificationService = Object.assign(new AdminNotificationService(), {
      userService: service.userService,
      notificationService: service.notificationService,
    });
    return { service, user, records, notifications };
  }

  it("包含 probe 的用户名注册后记录中风险并通知管理员", async () => {
    const { service, user, records, notifications } = createRiskService();
    assert.equal(await service.register("username", user as any), user);
    assert.equal(records.length, 1);
    assert.equal(records[0].type, "suspicious-register");
    assert.equal(records[0].level, "medium");
    assert.equal(records[0].userId, user.id);
    assert.equal(records[0].ip, "192.0.2.81");
    assert.match(String(records[0].detail), /test_ProBe_user/);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].userId, 1);
    assert.equal(notifications[0].options.useDefault, true);
    assert.match(notifications[0].options.body.content, /中风险/);
  });

  it("包含 probe 的用户登录签发 token 时记录并通知", async () => {
    const { service, user, records, notifications } = createRiskService("probe");
    const result = await service.generateToken(user as any);
    assert.equal(result.userId, user.id);
    assert.equal(records[0].type, "suspicious-login");
    assert.equal(records[0].level, "medium");
    assert.equal(notifications.length, 1);
  });

  it("普通用户名注册和登录保持正常", async () => {
    const { service, user, records, notifications } = createRiskService("alice");
    await service.register("username", user as any);
    await service.generateToken(user as any);
    assert.equal(records.length, 0);
    assert.equal(notifications.length, 0);
  });

  it("注册失败或禁用用户登录时不记录成功事件", async () => {
    const { service, user, records } = createRiskService();
    service.userService.register = async () => {
      throw new Error("注册失败");
    };
    await assert.rejects(() => service.register("username", user as any), /注册失败/);
    await assert.rejects(() => service.generateToken({ ...user, status: 0 } as any), /禁用/);
    assert.equal(records.length, 0);
  });

  it("通知发送失败仍完成注册和登录并保留风险记录", async () => {
    const { service, user, records } = createRiskService();
    service.notificationService.send = async () => {
      throw new Error("通知不可用");
    };
    await service.register("username", user as any);
    await service.generateToken(user as any);
    assert.equal(records.length, 2);
  });
});

describe("LoginService.generateScopedAccessToken", () => {
  it("adds the requested scopes to a short-lived JWT", async () => {
    const service = new LoginService();
    // 全局 jwt 过期时间大于受限令牌上限（6小时），验证受限令牌被截断到 6 小时
    (service as any).jwt = { expire: 8 * 60 * 60 };
    service.sysSettingsService = {
      async getSetting() {
        return { jwtKey: "test-secret" };
      },
    } as any;

    const result = await service.generateScopedAccessToken(
      {
        id: 1,
        username: "admin",
        roles: [1],
      },
      ["sys/ai"]
    );
    const payload = jwt.verify(result.token, "test-secret") as jwt.JwtPayload;

    assert.deepEqual(payload.scoped, ["sys/ai"]);
    // 受限令牌短时效：截断到 6 小时上限
    assert.equal(result.expire, 6 * 60 * 60);
  });
});

function createPasswordLoginService(oauthOnly: boolean) {
  const service = new LoginService();
  (service as any).jwt = { expire: 3600 };
  service.sysSettingsService = {
    async getPublicSettings() {
      return { oauthOnly };
    },
    async getSetting() {
      return { jwtKey: "test-secret" };
    },
  } as any;
  service.userService = {
    async findOne() {
      return {
        id: 1,
        username: "alice",
        password: "hash",
        passwordVersion: 1,
        status: 1,
      };
    },
    async checkPassword() {
      return true;
    },
  } as any;
  service.roleService = {
    async getRoleIdsByUserId() {
      return [];
    },
  } as any;
  service.twoFactorService = {
    async getSetting() {
      return { authenticator: { enabled: false } };
    },
  } as any;
  return service;
}

describe("LoginService.loginByPassword oauthOnly grace period", () => {
  const originalUptime = process.uptime;

  afterEach(() => {
    process.uptime = originalUptime;
  });

  it("allows password login during the first ten minutes after startup", async () => {
    process.uptime = () => 10 * 60 - 1;
    const service = createPasswordLoginService(true);

    const result = await service.loginByPassword({ username: "alice", password: "password", phoneCode: "86" });

    assert.equal(result.userId, 1);
  });

  it("rejects password login when the ten-minute startup window has elapsed", async () => {
    process.uptime = () => 10 * 60;
    const service = createPasswordLoginService(true);

    await assert.rejects(
      () => service.loginByPassword({ username: "alice", password: "password", phoneCode: "86" }),
      (error: any) => error?.message === "当前站点仅允许第三方登录，如果需要使用密码登录，请在服务重启后的前10分钟内登录"
    );
  });

  it("keeps password login available after ten minutes when oauthOnly is disabled", async () => {
    process.uptime = () => 10 * 60;
    const service = createPasswordLoginService(false);

    const result = await service.loginByPassword({ username: "alice", password: "password", phoneCode: "86" });

    assert.equal(result.userId, 1);
  });
});

describe("LoginService password brute-force risk detection", () => {
  const ip = "203.0.113.240";
  const spoofedIp = "203.0.113.241";
  const attemptKey = `login:password-bruteforce:attempts:${ip}`;
  const alertKey = `login:password-bruteforce:alert:${ip}`;
  const spoofedAttemptKey = `login:password-bruteforce:attempts:${spoofedIp}`;
  const spoofedAlertKey = `login:password-bruteforce:alert:${spoofedIp}`;
  const username = `brute-force-${ip}`;

  afterEach(() => {
    securityCache.delete(attemptKey);
    securityCache.delete(alertKey);
    securityCache.delete(spoofedAttemptKey);
    securityCache.delete(spoofedAlertKey);
    cache.delete(`login_error_times:${username}`);
    cache.delete(`login_block_times:${username}`);
    cache.delete(`login_block_duration:${username}`);
  });

  function createBruteForceLoginService() {
    const service = createPasswordLoginService(false);
    const risks: any[] = [];
    const notifications: any[] = [];
    service.userService = {
      findOne: async () => null,
      getAdmins: async () => [{ id: 1, email: "admin@example.invalid" }],
    } as any;
    service.riskRecordService = { add: async (risk: any) => risks.push(risk) } as any;
    service.notificationService = {
      getBindUrl: async (path: string) => `https://example.invalid/${path}`,
      send: async (request: any, userId: number) => notifications.push({ request, userId }),
    } as any;
    service.adminNotificationService = Object.assign(new AdminNotificationService(), {
      userService: service.userService,
      notificationService: service.notificationService,
    });
    (service as any).trustProxyCidrs = ["127.0.0.0/8", "::1/128"];
    return { service, risks, notifications };
  }

  function requestContext(remoteAddress: string, forwardedFor?: string) {
    return {
      req: { socket: { remoteAddress } },
      headers: forwardedFor ? { "x-forwarded-for": forwardedFor } : {},
    };
  }

  async function assertLoginFailure(service: LoginService, username: string, context: any, expected = /用户名或密码错误/) {
    await assert.rejects(
      () => service.loginByPassword({ username, password: "secret", phoneCode: "86" }, context),
      expected
    );
  }

  it("repeated invalid passwords create an actionable risk and alert site admins", async () => {
    const { service, risks, notifications } = createBruteForceLoginService();

    for (let attempt = 0; attempt < 10; attempt++) {
      await assertLoginFailure(service, `unknown-${attempt}`, requestContext(ip));
      assert.equal(risks.length, attempt < 9 ? 0 : 1);
    }

    assert.equal(risks[0].type, "password-brute-force");
    assert.equal(risks[0].level, "high");
    assert.equal(risks[0].ip, ip);
    assert.equal(risks[0].status, "alerted");
    assert.match(risks[0].detail, /15 分钟/);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].userId, 1);
    assert.match(notifications[0].request.body.title, /密码爆破/);
    assert.match(notifications[0].request.body.url, /sys\/security\/monitor/);
    assert.doesNotMatch(notifications[0].request.body.content, /secret|unknown-/);
  });

  it("detects repeated guesses on one account after its existing login lockout", async () => {
    const { service, risks, notifications } = createBruteForceLoginService();
    service.userService.findOne = async () => ({ id: 1, username, password: "hash", passwordVersion: 1 }) as any;
    service.userService.checkPassword = async () => false;

    for (let attempt = 0; attempt < 10; attempt++) {
      await assertLoginFailure(service, username, requestContext(ip), /用户名或密码错误|登录失败次数过多|账号被锁定/);
    }

    assert.equal(risks.length, 1);
    assert.equal(risks[0].type, "password-brute-force");
    assert.equal(risks[0].ip, ip);
    assert.equal(notifications.length, 1);
  });

  it("a notification failure does not hide the risk or change the login error", async () => {
    const { service, risks, notifications } = createBruteForceLoginService();
    service.notificationService.send = async (request: any, userId: number) => {
      notifications.push({ request, userId });
      throw new Error("notification unavailable");
    };

    for (let attempt = 0; attempt < 10; attempt++) {
      await assertLoginFailure(service, `unknown-${attempt}`, requestContext(ip));
    }

    assert.equal(risks.length, 1);
    assert.equal(notifications.length, 1);
  });

  it("does not record risks or send alerts before the threshold or for an invalid IP", async () => {
    const { service, risks, notifications } = createBruteForceLoginService();

    for (let attempt = 0; attempt < 9; attempt++) {
      await assertLoginFailure(service, `unknown-${attempt}`, requestContext(ip));
    }
    await assertLoginFailure(service, "unknown-invalid-ip", requestContext("not-an-ip"));

    assert.equal(risks.length, 0);
    assert.equal(notifications.length, 0);
  });

  it("sends one alert and records one risk per IP during its cooldown", async () => {
    const { service, risks, notifications } = createBruteForceLoginService();

    for (let attempt = 0; attempt < 20; attempt++) {
      await assertLoginFailure(service, `unknown-${attempt}`, requestContext(ip));
    }

    assert.equal(risks.length, 1);
    assert.equal(notifications.length, 1);
  });

  it("ignores spoofed forwarded addresses and normalizes IPv4-mapped remote addresses", async () => {
    const { service, risks, notifications } = createBruteForceLoginService();

    for (let attempt = 0; attempt < 10; attempt++) {
      await assertLoginFailure(service, `unknown-${attempt}`, requestContext("::ffff:203.0.113.241", ip));
    }

    assert.equal(risks.length, 1);
    assert.equal(risks[0].ip, spoofedIp);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0].request.body.content, new RegExp(spoofedIp));
  });
});

describe("LoginService.checkTwoFactorEnabled", () => {
  it("requires 2FA only when authenticator and login settings are enabled", async () => {
    const { LoginService: PlusLoginService } = await esmock("./login-service.js", {
      "@certd/plus-core": { isPlus: () => true },
    });
    const service = new PlusLoginService();
    service.twoFactorService = {
      async getSetting() {
        return { authenticator: { enabled: true }, loginEnabled: true };
      },
    } as any;

    await assert.rejects(() => service.checkTwoFactorEnabled(1), /已开启多重认证/);

    service.twoFactorService = {
      async getSetting() {
        return { authenticator: { enabled: true }, loginEnabled: false };
      },
    } as any;
    await assert.doesNotReject(() => service.checkTwoFactorEnabled(1));

    service.twoFactorService = {
      async getSetting() {
        return { authenticator: { enabled: false }, loginEnabled: true };
      },
    } as any;
    await assert.doesNotReject(() => service.checkTwoFactorEnabled(1));

    service.twoFactorService = {
      async getSetting() {
        return { authenticator: { enabled: true } };
      },
    } as any;
    await assert.rejects(() => service.checkTwoFactorEnabled(1), /已开启多重认证/);
  });
});


describe("LoginService 两步验证 Passkey", () => {
  async function createPlusService() {
    const { LoginService: PlusLoginService } = await esmock("./login-service.js", {
      "@certd/plus-core": { isPlus: () => true },
    });
    const service = new PlusLoginService();
    service.sysSettingsService = { async getPublicSettings() { return { passkeyEnabled: true } as any; } } as any;
    return service;
  }

  it("生成选项绑定登录用户与login2fa用途", async () => {
    const service = await createPlusService();
    securityCache.set("login_2fa_code:login-passkey-1", 11, { ttl: 60000 });
    let captured: any;
    service.passkeyService = {
      async generateAuthenticationOptions(_ctx: any, opts: any) {
        captured = opts;
        return { challenge: "challenge-1" };
      },
    } as any;
    const options: any = await service.generateTwoFactorPasskeyOptions("login-passkey-1", { ip: "10.2.0.10" } as any);
    assert.equal(options.challenge, "challenge-1");
    assert.deepEqual(captured, { userId: 11, purpose: "login2fa", userVerification: "required" });
    securityCache.delete("login_2fa_code:login-passkey-1");
  });

  it("验证通过后消费2FA会话并签发当前用户令牌", async () => {
    const service = await createPlusService();
    securityCache.set("login_2fa_code:login-passkey-2", 12, { ttl: 60000 });
    let verifyOpts: any;
    service.passkeyService = {
      async verifyAuthenticationResponse(_credential: any, _challenge: string, _ctx: any, opts: any) {
        verifyOpts = opts;
      },
    } as any;
    service.userService = { async info(id: number) { return { id, username: "u12", status: 1 }; } } as any;
    service.generateToken = async (user: any) => ({ token: "t", expire: 1, userId: user.id, username: user.username }) as any;
    const token: any = await service.loginByTwoFactorPasskey({ loginId: "login-passkey-2", credential: { id: "c" }, challenge: "ch" }, { ip: "10.2.0.10" } as any);
    assert.equal(token.userId, 12);
    assert.deepEqual(verifyOpts, { expectedUserId: 12, purpose: "login2fa", requireUserVerification: true });
    assert.equal(securityCache.get("login_2fa_code:login-passkey-2"), undefined);
  });

  it("登录会话过期时拒绝", async () => {
    const service = await createPlusService();
    await assert.rejects(() => service.generateTwoFactorPasskeyOptions("missing-login", { ip: "10.2.0.10" } as any), /超时/);
  });
});


describe("LoginService Passkey 主登录站点开关", () => {
  function createService(passkeyEnabled: boolean) {
    const service = new LoginService();
    service.sysSettingsService = {
      async getPublicSettings() {
        return { passkeyEnabled } as any;
      },
    } as any;
    const calls: string[] = [];
    service.passkeyService = {
      async generateAuthenticationOptions() {
        calls.push("generate");
        return { challenge: "ch" };
      },
      async loginByPasskey() {
        calls.push("login");
        return { id: 7, username: "u7", status: 1 };
      },
    } as any;
    service.generateToken = (async (user: any) => ({ token: "t", expire: 1, userId: user.id, username: user.username })) as any;
    return { service, calls };
  }

  it("站点关闭 Passkey 时拒绝生成选项和主登录", async () => {
    const { service, calls } = createService(false);
    await assert.rejects(() => service.generatePasskeyLoginOptions({ ip: "10.2.0.10" } as any), /未启用Passkey/);
    await assert.rejects(() => service.loginByPasskey({ credential: {}, challenge: "ch" }, { ip: "10.2.0.10" } as any), /未启用Passkey/);
    assert.deepEqual(calls, []);
  });

  it("站点开启 Passkey 时生成选项并完成主登录", async () => {
    const { service, calls } = createService(true);
    const options: any = await service.generatePasskeyLoginOptions({ ip: "10.2.0.10" } as any);
    assert.equal(options.challenge, "ch");
    const token: any = await service.loginByPasskey({ credential: { id: "c" }, challenge: "ch" }, { ip: "10.2.0.10" } as any);
    assert.equal(token.userId, 7);
    assert.deepEqual(calls, ["generate", "login"]);
  });
});

describe("LoginService Passkey主登录限流", () => {
  function createService() {
    const service = new LoginService();
    service.sysSettingsService = {
      async getPublicSettings() {
        return { passkeyEnabled: true } as any;
      },
    } as any;
    service.passkeyService = {
      async generateAuthenticationOptions() {
        return { challenge: "ch" };
      },
      async loginByPasskey() {
        throw new Error("Passkey不存在");
      },
    } as any;
    service.userService = {
      async info() {
        return { id: 1, username: "u", status: 1 };
      },
    } as any;
    service.generateToken = (async () => ({ token: "t", expire: 1, userId: 1, username: "u" })) as any;
    return service;
  }

  it("同一IP连续失败达到上限后拒绝", async () => {
    const service = createService();
    const ctx = { ip: "10.0.0.1" };
    for (let i = 0; i < 50; i++) {
      await assert.rejects(() => service.loginByPasskey({ credential: {}, challenge: "ch" }, ctx), /Passkey不存在/);
    }
    await assert.rejects(() => service.loginByPasskey({ credential: {}, challenge: "ch" }, ctx), /次数过多/);
  });

  it("成功登录后清除失败计数", async () => {
    const service = createService();
    const ctx = { ip: "10.0.0.2" };
    for (let i = 0; i < 49; i++) {
      await assert.rejects(() => service.loginByPasskey({ credential: {}, challenge: "ch" }, ctx), /Passkey不存在/);
    }
    service.passkeyService = {
      async loginByPasskey() {
        return { id: 1, username: "u", status: 1 };
      },
    } as any;
    await service.loginByPasskey({ credential: {}, challenge: "ch" }, ctx);

    service.passkeyService = {
      async loginByPasskey() {
        throw new Error("Passkey不存在");
      },
    } as any;
    await assert.rejects(
      () => service.loginByPasskey({ credential: {}, challenge: "ch" }, ctx),
      (e: any) => !/次数过多/.test(String(e?.message))
    );
  });

  it("同一IP轮换credential ID不能绕过IP总失败桶", async () => {
    const service = createService();
    const ctx = { ip: "10.4.0.1" };
    for (let i = 0; i < 100; i++) {
      await assert.rejects(() => service.loginByPasskey({ credential: { id: `cred-${i}` }, challenge: "ch" }, ctx), /Passkey不存在/);
    }
    await assert.rejects(() => service.loginByPasskey({ credential: { id: "cred-overflow" }, challenge: "ch" }, ctx), /次数过多/);
  });

  it("同一IP生成Challenge超过上限后拒绝", async () => {
    const service = createService();
    const ctx = { ip: "10.0.0.3" };
    for (let i = 0; i < 60; i++) {
      await service.generatePasskeyLoginOptions(ctx);
    }
    await assert.rejects(() => service.generatePasskeyLoginOptions(ctx), /过于频繁/);
  });
});

describe("LoginService 两步验证Passkey限流", () => {
  async function createPlusService() {
    const { LoginService: PlusLoginService } = await esmock("./login-service.js", {
      "@certd/plus-core": { isPlus: () => true },
    });
    const service = new PlusLoginService();
    service.sysSettingsService = {
      async getPublicSettings() {
        return { passkeyEnabled: true } as any;
      },
    } as any;
    service.userService = {
      async info(id: number) {
        return { id, username: `u${id}`, status: 1 };
      },
    } as any;
    service.generateToken = (async (user: any) => ({ token: "t", expire: 1, userId: user.id, username: user.username })) as any;
    service.passkeyService = {
      async generateAuthenticationOptions() {
        return { challenge: "ch" };
      },
      async verifyAuthenticationResponse() {
        throw new Error("Passkey验证失败");
      },
    } as any;
    return service;
  }

  it("同一IP生成Challenge达到上限后拒绝", async () => {
    const service = await createPlusService();
    const loginId = "limit-2fa-challenge";
    securityCache.set(`login_2fa_code:${loginId}`, 41, { ttl: 60000 });
    const ctx = { ip: "10.1.0.1" };
    for (let i = 0; i < 60; i++) {
      await service.generateTwoFactorPasskeyOptions(loginId, ctx);
    }
    await assert.rejects(() => service.generateTwoFactorPasskeyOptions(loginId, ctx), /过于频繁/);
  });

  it("同一IP+用户失败达到上限后拒绝，不同IP互不影响", async () => {
    const service = await createPlusService();
    const loginId = "limit-2fa-fail";
    securityCache.set(`login_2fa_code:${loginId}`, 42, { ttl: 60000 });
    const ctx = { ip: "10.1.0.2" };
    for (let i = 0; i < 50; i++) {
      await assert.rejects(() => service.loginByTwoFactorPasskey({ loginId, credential: {}, challenge: "ch" }, ctx), /Passkey验证失败/);
    }
    await assert.rejects(() => service.loginByTwoFactorPasskey({ loginId, credential: {}, challenge: "ch" }, ctx), /次数过多/);

    await assert.rejects(
      () => service.loginByTwoFactorPasskey({ loginId, credential: {}, challenge: "ch" }, { ip: "10.1.0.3" }),
      (e: any) => !/次数过多/.test(String(e?.message))
    );
  });

  it("成功登录后清除两步验证失败计数", async () => {
    const service = await createPlusService();
    const loginId = "limit-2fa-success";
    securityCache.set(`login_2fa_code:${loginId}`, 43, { ttl: 60000 });
    const ctx = { ip: "10.1.0.4" };
    for (let i = 0; i < 49; i++) {
      await assert.rejects(() => service.loginByTwoFactorPasskey({ loginId, credential: {}, challenge: "ch" }, ctx), /Passkey验证失败/);
    }
    service.passkeyService = {
      async verifyAuthenticationResponse() {},
    } as any;
    await service.loginByTwoFactorPasskey({ loginId, credential: {}, challenge: "ch" }, ctx);

    const nextLoginId = "limit-2fa-success-next";
    securityCache.set(`login_2fa_code:${nextLoginId}`, 43, { ttl: 60000 });
    service.passkeyService = {
      async verifyAuthenticationResponse() {
        throw new Error("Passkey验证失败");
      },
    } as any;
    await assert.rejects(
      () => service.loginByTwoFactorPasskey({ loginId: nextLoginId, credential: {}, challenge: "ch" }, ctx),
      (e: any) => !/次数过多/.test(String(e?.message))
    );
  });

  it("并发失败请求不能突破两步验证失败上限", async () => {
    const service = await createPlusService();
    const loginId = "limit-2fa-concurrent-fail";
    securityCache.set(`login_2fa_code:${loginId}`, 45, { ttl: 60000 });
    const ctx = { ip: "10.1.0.6" };
    const results = await Promise.allSettled(
      Array.from({ length: 61 }, () => service.loginByTwoFactorPasskey({ loginId, credential: {}, challenge: "ch" }, ctx))
    );
    const rateLimited = results.filter(item => item.status === "rejected" && /次数过多/.test(String(item.reason?.message))).length;
    const attempted = results.filter(item => item.status === "rejected" && /Passkey验证失败/.test(String(item.reason?.message))).length;
    assert.equal(rateLimited >= 1, true);
    assert.equal(attempted <= 50, true);
  });

  it("并发请求不能突破两步验证Challenge上限", async () => {
    const service = await createPlusService();
    const loginId = "limit-2fa-concurrent";
    securityCache.set(`login_2fa_code:${loginId}`, 44, { ttl: 60000 });
    const ctx = { ip: "10.1.0.5" };
    const results = await Promise.allSettled(Array.from({ length: 61 }, () => service.generateTwoFactorPasskeyOptions(loginId, ctx)));
    const fulfilled = results.filter(item => item.status === "fulfilled").length;
    assert.equal(fulfilled <= 60, true);
    assert.equal(results.some(item => item.status === "rejected" && /频繁/.test(String(item.reason?.message))), true);
  });
});

describe("LoginService Passkey客户端IP解析", () => {
  it("只采信可信代理的XFF，非可信来源回退socket IP", () => {
    const service = new LoginService();
    (service as any).trustProxyCidrs = ["10.0.0.0/8"];

    const trusted = (service as any).getPasskeyClientKey({
      req: { socket: { remoteAddress: "10.0.0.2" } },
      headers: { "x-forwarded-for": "203.0.113.9" },
    });
    assert.equal(trusted, "203.0.113.9");

    const untrusted = (service as any).getPasskeyClientKey({
      req: { socket: { remoteAddress: "203.0.113.9" } },
      headers: { "x-forwarded-for": "1.2.3.4" },
    });
    assert.equal(untrusted, "203.0.113.9");
  });

  it("无法识别IP时拒绝，不使用全站unknown桶", () => {
    const service = new LoginService();
    assert.throws(() => (service as any).getPasskeyClientKey({}), /无法识别客户端IP/);
  });
});


describe("LoginService 两步验证会话原子消费", () => {
  async function createPlusService() {
    const { LoginService: PlusLoginService } = await esmock("./login-service.js", {
      "@certd/plus-core": { isPlus: () => true },
    });
    const service = new PlusLoginService();
    service.sysSettingsService = { async getPublicSettings() { return { passkeyEnabled: true } as any; } } as any;
    service.userService = { async info(id: number) { return { id, username: `u${id}`, status: 1 }; } } as any;
    service.generateToken = async (user: any) => ({ token: "t", expire: 1, userId: user.id, username: user.username }) as any;
    return service;
  }

  it("同一loginId并发验证时最多一个请求签发JWT", async () => {
    const service = await createPlusService();
    const loginId = "concurrent-passkey-session";
    securityCache.set(`login_2fa_code:${loginId}`, 31, { ttl: 60000 });
    let started = 0;
    let releaseBoth: () => void = () => undefined;
    const bothStarted = new Promise<void>(resolve => (releaseBoth = resolve));
    service.passkeyService = {
      async verifyAuthenticationResponse() {
        started++;
        if (started === 2) {
          releaseBoth();
        }
        await bothStarted;
      },
    } as any;
    let issued = 0;
    service.generateToken = (async (user: any) => {
      issued++;
      return { token: "t", expire: 1, userId: user.id, username: user.username };
    }) as any;
    const results = await Promise.allSettled([
      service.loginByTwoFactorPasskey({ loginId, credential: { id: "c1" }, challenge: "ch-1" }, { ip: "10.2.0.10" } as any),
      service.loginByTwoFactorPasskey({ loginId, credential: { id: "c2" }, challenge: "ch-2" }, { ip: "10.2.0.10" } as any),
    ]);
    assert.equal(results.filter(item => item.status === "fulfilled").length, 1);
    assert.equal(issued, 1, "最多只能签发一次JWT");
    assert.equal(securityCache.get(`login_2fa_code:${loginId}`), undefined);
  });

  it("已消费的loginId再次Passkey登录必须失败", async () => {
    const service = await createPlusService();
    const loginId = "consumed-passkey-session";
    securityCache.set(`login_2fa_code:${loginId}`, 32, { ttl: 60000 });
    service.passkeyService = { async verifyAuthenticationResponse() {} } as any;
    await service.loginByTwoFactorPasskey({ loginId, credential: { id: "c1" }, challenge: "ch" }, { ip: "10.2.0.10" } as any);
    await assert.rejects(() => service.loginByTwoFactorPasskey({ loginId, credential: { id: "c1" }, challenge: "ch2" }, { ip: "10.2.0.10" } as any), /超时|失效/);
  });

  it("Passkey登录关闭时拒绝", async () => {
    const service = await createPlusService();
    service.sysSettingsService = { async getPublicSettings() { return { passkeyEnabled: false } as any; } } as any;
    securityCache.set("login_2fa_code:disabled-passkey", 33, { ttl: 60000 });
    await assert.rejects(() => service.loginByTwoFactorPasskey({ loginId: "disabled-passkey", credential: {}, challenge: "ch" }, { ip: "10.2.0.10" } as any), /未启用Passkey/);
    securityCache.delete("login_2fa_code:disabled-passkey");
  });

  it("用户被禁用时不签发JWT且会话已消费", async () => {
    const service = await createPlusService();
    const loginId = "disabled-user-passkey";
    securityCache.set(`login_2fa_code:${loginId}`, 34, { ttl: 60000 });
    service.userService = { async info(id: number) { return { id, username: "disabled", status: 0 }; } } as any;
    service.passkeyService = {
      async verifyAuthenticationResponse() {},
    } as any;
    service.generateToken = (LoginService.prototype as any).generateToken;
    await assert.rejects(() => service.loginByTwoFactorPasskey({ loginId, credential: { id: "c" }, challenge: "ch" }, { ip: "10.2.0.10" } as any), /禁用/);
    assert.equal(securityCache.get(`login_2fa_code:${loginId}`), undefined);
  });

  it("OTP登录验证通过后原子消费会话，重复使用失败", async () => {
    const service = await createPlusService();
    const loginId = "otp-consume";
    securityCache.set(`login_2fa_code:${loginId}`, 35, { ttl: 60000 });
    service.twoFactorService = { async verifyAuthenticatorCode() {} } as any;
    await service.loginByTwoFactor({ loginId, verifyCode: "123456" });
    await assert.rejects(() => service.loginByTwoFactor({ loginId, verifyCode: "123456" }), /超时/);
  });
});
