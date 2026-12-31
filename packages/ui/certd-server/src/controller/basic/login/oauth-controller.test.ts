import assert from "node:assert/strict";
import esmock from "esmock";
import { ConnectController } from "./oauth-controller.js";
import { OidcOauthProvider } from "../../../plugins/plugin-oauth/oidc/plugin-oidc.js";
import { WxOauthProvider } from "../../../plugins/plugin-oauth/wx/plugin-wx.js";

describe("OAuth 授权 state", () => {
  const redirectUri = "https://certd.example/api/oauth/callback/provider";
  const state = "controller-state";

  it("微信保留扫码和微信内两种授权方式，并传递相同 state", async () => {
    const provider = new WxOauthProvider();
    for (const [from, path, scope] of [
      ["web", "/connect/qrconnect", "snsapi_login"],
      ["wx", "/connect/oauth2/authorize", "snsapi_userinfo"],
    ]) {
      const result = await provider.buildLoginUrl({ redirectUri, from, state });
      const url = new URL(result.loginUrl);
      assert.equal(url.pathname, path);
      assert.equal(url.searchParams.get("scope"), scope);
      assert.equal(url.searchParams.get("state"), state);
    }
  });

  it("OIDC 传递控制器 state，并保留 PKCE 和 OIDC nonce", async () => {
    const provider = new OidcOauthProvider();
    const authorizeUrl = new URL("https://provider.example/authorize");
    Object.assign(provider, {
      async getClient() {
        return {
          config: {},
          client: {
            randomPKCECodeVerifier: () => "verifier",
            calculatePKCECodeChallenge: async () => "challenge",
            randomNonce: () => "oidc-nonce",
            buildAuthorizationUrl(_config: unknown, params: Record<string, string>) {
              authorizeUrl.search = new URLSearchParams(params).toString();
              return authorizeUrl;
            },
          },
        };
      },
    });
    const result = await provider.buildLoginUrl({ redirectUri, state });
    assert.equal(authorizeUrl.searchParams.get("state"), state);
    assert.equal(authorizeUrl.searchParams.get("code_challenge"), "challenge");
    assert.deepEqual(result.ticketValue, { codeVerifier: "verifier", state, nonce: "oidc-nonce" });
  });

  it("每次授权使用新的 nonce，错误 state 在调用提供商前被拒绝", async () => {
    const { ConnectController: Controller } = await esmock("./oauth-controller.js", {
      "@certd/plus-core": { checkPlus() {} },
    });
    const controller = new Controller();
    const states: string[] = [];
    const tickets = new Map<string, { state: string }>();
    let cookie: string;
    let callbacks = 0;
    Object.assign(controller, {
      ctx: { request: {}, cookies: { get: () => cookie, set: (_name: string, value: string) => { cookie = value; } } },
      ok: (value: unknown) => value,
      sysSettingsService: {
        async getPublicSettings() {
          return { oauthEnabled: true, oauthProviders: { github: { addonId: 1 } } };
        },
        async getSetting() {
          return { bindUrl: "https://certd.example/" };
        },
      },
      addonGetterService: {
        async getAddonById() {
          return {
            async buildLoginUrl(params: { state: string; from: string }) {
              states.push(params.state);
              assert.equal(params.from, "wx");
              return { loginUrl: redirectUri, ticketValue: {} };
            },
            async onCallback() {
              callbacks++;
            },
          };
        },
      },
      codeService: {
        setValidationValue(value: { state: string }) {
          const key = String(tickets.size);
          tickets.set(key, value);
          return key;
        },
        consumeValidationValue(key: string, validate: (value: { state: string }) => boolean) {
          const value = tickets.get(key);
          if (value && validate(value)) {
            tickets.delete(key);
            return value;
          }
        },
      },
    });
    await controller.login({ type: "github", from: "wx" });
    await controller.login({ type: "github", from: "wx" });
    assert.notEqual(states[0], states[1]);
    const decoded = JSON.parse(Buffer.from(states[1], "base64").toString("utf8"));
    assert.deepEqual(Object.keys(decoded), ["forType", "nonce"]);
    assert.equal(decoded.forType, "login");
    await assert.rejects(() => controller.callback("github", { state: states[0] }), /state校验失败/);
    assert.equal(callbacks, 0);
  });
});

describe("OAuth 绑定确认", () => {
  function createController(userId = 7, ticketUserId = 7, cookie = "browser") {
    const controller = new ConnectController();
    const writes: unknown[] = [];
    const ticket = { purpose: "oauthResult", forType: "bind", userId: ticketUserId, browserKey: "browser", type: "github", userInfo: { openId: "account" } };
    let available = true;
    Object.assign(controller, {
      ctx: { cookies: { get: () => cookie } },
      getUserId: () => userId,
      ok: (value: unknown) => value,
      auditLog() {},
      twoFactorService: {
        async verifyPassword(_userId: number, password: string) {
          if (password !== "correct") {
            throw new Error("密码错误");
          }
        },
      },
      codeService: {
        getValidationValue: () => (available ? ticket : undefined),
        consumeValidationValue(_code: string, validate: (value: typeof ticket) => boolean) {
          if (available && validate(ticket)) {
            available = false;
            return ticket;
          }
        },
      },
      oauthBoundService: {
        async bind(value: unknown) {
          writes.push(value);
        },
      },
    });
    return { controller, writes };
  }

  it("要求确认和正确密码，验证后仅绑定一次", async () => {
    const { controller, writes } = createController();
    const request = { validationCode: "ticket", password: "correct" };
    await assert.rejects(() => controller.bind(request), /确认/);
    await assert.rejects(() => controller.bind({ ...request, confirmed: true, password: "wrong" }), /密码错误/);
    assert.deepEqual(writes, []);
    await controller.bind({ ...request, confirmed: true });
    await assert.rejects(() => controller.bind({ ...request, confirmed: true }), /授权/);
    assert.deepEqual(writes, [{ userId: 7, type: "github", openId: "account" }]);
  });

  it("拒绝其他用户和浏览器使用绑定票据", async () => {
    for (const context of [createController(8), createController(7, 7, "other")]) {
      await assert.rejects(() => context.controller.bind({ validationCode: "ticket", confirmed: true, password: "correct" }), /授权/);
      assert.deepEqual(context.writes, []);
    }
  });
});
