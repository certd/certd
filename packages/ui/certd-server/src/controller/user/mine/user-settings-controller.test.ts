import assert from "node:assert/strict";
import { getClassMetadata, WEB_ROUTER_KEY } from "@midwayjs/core";
import { UserSettingsController } from "./user-settings-controller.js";
import { UserPreferencesSetting, UserTwoFactorSetting } from "../../../modules/mine/service/models.js";

describe("UserSettingsController routes", () => {
  it("only exposes routes used by the frontend", () => {
    const routes = getClassMetadata<Array<{ path: string }>>(WEB_ROUTER_KEY, UserSettingsController);
    const paths = routes.map(route => route.path).sort();

    assert.deepEqual(paths, ["/get", "/grant/get", "/grant/save", "/preferences/get", "/preferences/save", "/save"]);
  });
});

describe("UserSettingsController private settings", () => {
  it("marks the two-factor setting model as private", () => {
    assert.equal(UserTwoFactorSetting.__private__, true);
    assert.equal(UserPreferencesSetting.__private__, false);
  });

  it("blocks generic reads of private settings", async () => {
    const controller = new UserSettingsController();
    let readCalled = false;
    controller.getUserId = () => 7;
    controller.service = {
      async getByKey() {
        readCalled = true;
        return null;
      },
    } as any;

    await assert.rejects(() => controller.get(UserTwoFactorSetting.__key__), /私有设置/);
    assert.equal(readCalled, false);
  });

  it("blocks generic writes of private settings", async () => {
    const controller = new UserSettingsController();
    let saveCalled = false;
    controller.getUserId = () => 7;
    controller.service = {
      async save() {
        saveCalled = true;
      },
    } as any;

    await assert.rejects(() => controller.save({ key: UserTwoFactorSetting.__key__ } as any), /私有设置/);
    assert.equal(saveCalled, false);
  });

  it("allows generic reads of public settings", async () => {
    const controller = new UserSettingsController();
    controller.getUserId = () => 7;
    controller.ok = value => value as any;
    controller.service = {
      async getByKey() {
        return { key: "script_templates", setting: "{}" };
      },
    } as any;

    const result = await controller.get("script_templates");

    assert.deepEqual(result, { key: "script_templates", setting: "{}" });
  });
});
