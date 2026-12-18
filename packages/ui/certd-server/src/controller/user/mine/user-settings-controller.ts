import { ALL, Body, Controller, Inject, Post, Provide, Query } from "@midwayjs/core";
import { BaseController, Constants } from "@certd/lib-server";
import { UserSettingsService } from "../../../modules/mine/service/user-settings-service.js";
import { UserSettingsEntity } from "../../../modules/mine/entity/user-settings.js";
import { isPrivateUserSetting, UserGrantSetting, UserPreferencesSetting } from "../../../modules/mine/service/models.js";
import { isPlus } from "@certd/plus-core";
import { merge } from "lodash-es";
import { ApiTags } from "@midwayjs/swagger";
import { parseUserPreferencesPayload } from "./user-preferences.js";
import { AuditType } from "../../../modules/sys/enterprise/service/audit-constants.js";

/**
 */
@Provide()
@Controller("/api/user/settings")
@ApiTags(["mine"])
export class UserSettingsController extends BaseController {
  @Inject()
  service: UserSettingsService;

  getAuditType(): string {
    return AuditType.mine.value;
  }

  private assertSettingIsPublic(key: string) {
    if (isPrivateUserSetting(key)) {
      throw new Error("私有设置只能通过专用接口管理");
    }
  }

  @Post("/save", { description: Constants.per.authOnly, summary: "保存用户设置" })
  async save(@Body(ALL) bean: UserSettingsEntity) {
    this.assertSettingIsPublic(bean.key);
    bean.userId = this.getUserId();
    delete bean.projectId;
    await this.service.save(bean);
    this.auditLog({ content: "保存了用户设置" });
    return this.ok({});
  }

  @Post("/get", { description: Constants.per.authOnly, summary: "获取用户设置" })
  async get(@Query("key") key: string) {
    this.assertSettingIsPublic(key);
    const userId = this.getUserId();
    const entity = await this.service.getByKey(key, userId, null);
    return this.ok(entity);
  }

  @Post("/grant/get", { description: Constants.per.authOnly, summary: "获取授权设置" })
  async grantSettingsGet() {
    const userId = this.getUserId();
    const setting = await this.service.getSetting<UserGrantSetting>(userId, null, UserGrantSetting);
    return this.ok(setting);
  }

  @Post("/grant/save", { description: Constants.per.authOnly, summary: "保存授权设置" })
  async grantSettingsSave(@Body(ALL) bean: UserGrantSetting) {
    if (!isPlus()) {
      throw new Error("本功能需要开通Certd专业版");
    }
    const userId = this.getUserId();
    const setting = new UserGrantSetting();
    merge(setting, bean);

    await this.service.saveSetting(userId, null, setting);
    this.auditLog({ content: `保存了授权设置 「${setting.allowAdminViewCerts ? "允许管理员查看证书" : "禁止管理员查看证书"}」` });
    return this.ok({});
  }

  @Post("/preferences/get", { description: Constants.per.authOnly, summary: "获取用户偏好设置" })
  async preferencesGet() {
    const userId = this.getUserId();
    const entity = await this.service.getByKey(UserPreferencesSetting.__key__, userId, null);
    if (!entity?.setting) {
      return this.ok(null);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(entity.setting);
    } catch {
      return this.ok(null);
    }
    return this.ok(parseUserPreferencesPayload(parsed));
  }

  @Post("/preferences/save", { description: Constants.per.authOnly, summary: "保存用户偏好设置" })
  async preferencesSave(@Body(ALL) bean: any) {
    const userId = this.getUserId();
    const preferences = parseUserPreferencesPayload(bean);
    if (!preferences) {
      throw new Error("偏好设置内容无效");
    }
    // 整份替换，避免 saveSetting 深合并留下已恢复为默认值的旧字段
    const entity = new UserSettingsEntity();
    entity.key = UserPreferencesSetting.__key__;
    entity.title = UserPreferencesSetting.__title__;
    entity.userId = userId;
    entity.setting = JSON.stringify({ preferences });
    await this.service.save(entity);
    this.auditLog({ content: "保存了用户偏好设置" });
    return this.ok({});
  }
}
