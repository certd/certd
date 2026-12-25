import assert from "node:assert/strict";
import { getClassMetadata, WEB_ROUTER_KEY } from "@midwayjs/core";
import { Constants, SysPublicSettings } from "@certd/lib-server";
import esmock from "esmock";

type SettingsController = typeof import("./settings-controller.js").BasicSettingsController;

async function createController() {
  const { BasicSettingsController } = await esmock<{ BasicSettingsController: SettingsController }>("./settings-controller.js", {
    "@certd/plus-core": { isPlus: () => true, isComm: () => true },
  });
  const controller = new BasicSettingsController();
  const sysPublic = Object.assign(new SysPublicSettings(), {
    registerMode: "invite",
    defaultLoginType: "sms",
    smsLoginEnabled: true,
    oauthProviders: { example: { addonId: 7 } },
    notice: "登录后显示",
    futureSetting: "新字段默认不公开",
  });
  controller.getSysPublic = async () => sysPublic;
  const siteInfo = { title: "Test", loginLogo: "logo-key", licenseTo: "Test Ltd", internal: "hidden" };
  controller.getSiteInfo = async () => siteInfo;
  return { BasicSettingsController, controller };
}

describe("BasicSettingsController settings routes", () => {
  it("allows anonymous access only to the public settings route of the two", async () => {
    const { BasicSettingsController } = await createController();
    const routes = getClassMetadata<Array<{ path: string; description: string }>>(WEB_ROUTER_KEY, BasicSettingsController);
    assert.equal(routes.find(route => route.path === "/public")?.description, Constants.per.guest);
    assert.equal(routes.find(route => route.path === "/all")?.description, Constants.per.authOnly);
  });

  it("returns only allowlisted fields and checks invite registration with the request IP", async () => {
    const { controller } = await createController();
    const rateLimit: string[] = [];
    controller.registerInviteService = {
      assertRateLimit(ip: string, action: string) {
        rateLimit.push(ip, action);
      },
      async cleanupInvalid() {},
      async findUsableByToken(token: string) {
        return token === "usable";
      },
    } as unknown as typeof controller.registerInviteService;

    const { data } = await controller.getPublicSettings("usable", "192.0.2.10");
    assert.deepEqual(Object.keys(data).sort(), ["edition", "registerStatus", "siteInfo", "sysPublic"]);
    assert.deepEqual(JSON.parse(JSON.stringify(data.siteInfo)), { title: "Test", loginLogo: "logo-key", licenseTo: "Test Ltd" });
    assert.deepEqual(data.edition, { isPlus: true, isComm: true });
    assert.equal(data.sysPublic.defaultLoginType, "sms");
    for (const field of ["oauthProviders", "notice", "futureSetting", "adminMode"]) {
      assert.equal(Object.hasOwn(data.sysPublic as object, field), false);
    }
    assert.deepEqual(rateLimit, ["192.0.2.10", "status"]);
    assert.deepEqual(data.registerStatus, { mode: "invite", canRegister: true, methods: { username: true, email: false, mobile: false } });

    const invalid = await controller.getPublicSettings("invalid", "192.0.2.10");
    assert.deepEqual(invalid.data.registerStatus, { mode: "invite", canRegister: false, methods: { username: false, email: false, mobile: false } });
  });

  it("reports available methods when registration is open", async () => {
    const { controller } = await createController();
    const settings = Object.assign(new SysPublicSettings(), { registerMode: "open" as const, emailRegisterEnabled: true });
    controller.getSysPublic = async () => settings;

    const { data } = await controller.getPublicSettings();
    assert.deepEqual(data.registerStatus, { mode: "open", canRegister: true, methods: { username: true, email: true, mobile: false } });
  });

  it("keeps closed registration unavailable even with an invite token", async () => {
    const { controller } = await createController();
    const settings = Object.assign(new SysPublicSettings(), { registerMode: "closed" as const });
    controller.getSysPublic = async () => settings;

    const { data } = await controller.getPublicSettings("unused", "192.0.2.10");
    assert.deepEqual(data.registerStatus, { mode: "closed", canRegister: false, methods: { username: false, email: false, mobile: false } });
  });
});
