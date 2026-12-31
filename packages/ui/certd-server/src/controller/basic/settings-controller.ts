import { Config, Controller, Get, Inject, Post, Provide, Query, RequestIP } from "@midwayjs/core";
import { BaseController, Constants, SysHeaderMenus, SysInstallInfo, SysPublicSettings, SysSettingsService, SysSiteEnv, SysSiteInfo, SysSuiteSetting } from "@certd/lib-server";
import { AppKey, getPlusInfo, isComm, isPlus } from "@certd/plus-core";
import { SysInviteCommissionSetting } from "@certd/commercial-core";
import { cloneDeep } from "lodash-es";
import { getVersion } from "../../utils/version.js";
import { http, logger } from "@certd/basic";
import { RegisterInviteService, resolveRegisterMode } from "../../modules/login/service/register-invite-service.js";
import { isDatabaseRestoreRunning } from "../../modules/db/db-backup-setting-service.js";

/**
 */
@Provide()
@Controller("/api/basic/settings")
export class BasicSettingsController extends BaseController {
  @Inject()
  sysSettingsService: SysSettingsService;
  @Config("account.server.baseUrl")
  accountServerBaseUrl: any;

  @Config("release.mode")
  releaseMode: "stable" | "latest";

  @Config("agent")
  agentConfig: SysSiteEnv["agent"];

  @Inject()
  registerInviteService: RegisterInviteService;

  public async getSysPublic() {
    return await this.sysSettingsService.getSetting<SysPublicSettings & { defaultLoginType?: string }>(SysPublicSettings);
  }

  public async getInstallInfo() {
    const settings: SysInstallInfo = await this.sysSettingsService.getSetting(SysInstallInfo);
    settings.accountServerBaseUrl = this.accountServerBaseUrl;
    settings.appKey = AppKey;
    return settings;
  }

  public async getSiteInfo() {
    return await this.sysSettingsService.getSetting<SysSiteInfo & { licenseTo?: string; licenseToUrl?: string }>(SysSiteInfo);
  }

  public async getHeaderMenus() {
    return await this.sysSettingsService.getSetting(SysHeaderMenus);
  }

  public async getSuiteSetting() {
    if (!isComm()) {
      return { enabled: false };
    }
    const setting = await this.sysSettingsService.getSetting<SysSuiteSetting>(SysSuiteSetting);
    return {
      enabled: setting.enabled,
    };
  }

  public async getInviteSetting() {
    if (!isComm()) {
      return { enabled: false };
    }
    const setting = await this.sysSettingsService.getSetting<SysInviteCommissionSetting>(SysInviteCommissionSetting);
    return {
      enabled: setting.enabled,
      levelEnabled: setting.levelEnabled === true,
      fixedCommissionRate: setting.fixedCommissionRate || 10,
    };
  }

  public async getSiteEnv() {
    const env: SysSiteEnv = {
      agent: this.agentConfig,
    };
    return env;
  }

  async plusInfo() {
    const res = getPlusInfo();
    const copy = cloneDeep(res);
    delete copy.secret;
    return copy;
  }

  @Post("/restoreStatus", { description: Constants.per.guest, summary: "查询数据库是否正在恢复" })
  getRestoreStatus() {
    return this.ok({ running: isDatabaseRestoreRunning() });
  }

  @Get("/productInfo", { description: Constants.per.guest })
  async getProductInfo() {
    const info = await http.request({
      url: "https://app.handfree.work/certd/info.json",
    });
    return this.ok(info);
  }

  private async getRegisterStatus(sysPublic: SysPublicSettings, inviteToken?: string, remoteIp?: string) {
    const mode = resolveRegisterMode(sysPublic);
    const methods = {
      username: sysPublic.usernameRegisterEnabled !== false,
      email: sysPublic.emailRegisterEnabled === true,
      mobile: sysPublic.mobileRegisterEnabled === true,
    };
    if (mode === "open") {
      return { mode, canRegister: true, methods };
    }
    if (mode === "invite" && inviteToken) {
      this.registerInviteService.assertRateLimit(remoteIp || "unknown", "status");
      await this.registerInviteService.cleanupInvalid().catch(() => undefined);
      const usable = await this.registerInviteService.findUsableByToken(inviteToken);
      if (usable) {
        return { mode, canRegister: true, methods };
      }
    }
    return { mode, canRegister: false, methods: { username: false, email: false, mobile: false } };
  }

  @Get("/public", { description: Constants.per.guest })
  async getPublicSettings(@Query("inviteToken") inviteToken?: string, @RequestIP() remoteIp?: string) {
    const settings = await this.getSysPublic();
    const registerStatus = await this.getRegisterStatus(settings, inviteToken, remoteIp);
    const commercial = Boolean(isComm());
    let siteInfo: Awaited<ReturnType<BasicSettingsController["getSiteInfo"]>> = {};
    if (commercial) {
      const { title, slogan, logo, loginLogo, licenseTo, licenseToUrl } = await this.getSiteInfo();
      siteInfo = { title, slogan, logo, loginLogo, licenseTo, licenseToUrl };
    }

    return this.ok({
      sysPublic: {
        registerEnabled: settings.registerEnabled,
        usernameRegisterEnabled: settings.usernameRegisterEnabled,
        emailRegisterEnabled: settings.emailRegisterEnabled,
        mobileRegisterEnabled: settings.mobileRegisterEnabled,
        smsLoginEnabled: settings.smsLoginEnabled,
        defaultLoginType: settings.defaultLoginType,
        selfServicePasswordRetrievalEnabled: settings.selfServicePasswordRetrievalEnabled,
        captchaEnabled: settings.captchaEnabled,
        captchaType: settings.captchaType,
        captchaAddonId: settings.captchaAddonId,
        passkeyEnabled: settings.passkeyEnabled,
        oauthEnabled: settings.oauthEnabled,
        oauthOnly: settings.oauthOnly,
        oauthAutoRedirect: settings.oauthAutoRedirect,
        oauthAutoRegister: settings.oauthAutoRegister,
        homePageEnabled: settings.homePageEnabled,
        icpNo: settings.icpNo,
        mpsNo: settings.mpsNo,
      },
      siteInfo,
      edition: { isPlus: Boolean(isPlus()), isComm: commercial },
      registerStatus,
    });
  }

  @Get("/all", { description: Constants.per.authOnly })
  async getAllSettings(@Query("inviteToken") inviteToken?: string, @RequestIP() remoteIp?: string) {
    const sysPublic = await this.getSysPublic();
    const registerStatus = await this.getRegisterStatus(sysPublic, inviteToken, remoteIp);
    const installInfo = await this.getInstallInfo();
    let siteInfo = {};
    if (isComm()) {
      siteInfo = await this.getSiteInfo();
    }
    const siteEnv = await this.getSiteEnv();
    const plusInfo = await this.plusInfo();
    const headerMenus = await this.getHeaderMenus();
    const suiteSetting = await this.getSuiteSetting();
    const inviteSetting = await this.getInviteSetting();
    const version = await getVersion();
    logger.info(`当前版本模式：${this.releaseMode}, 当前版本：${version}`);
    return this.ok({
      sysPublic,
      installInfo,
      siteInfo,
      siteEnv,
      plusInfo,
      headerMenus,
      suiteSetting,
      inviteSetting,
      registerStatus,
      app: {
        time: new Date().getTime(),
        version,
        releaseMode: this.releaseMode,
      },
    });
  }
}
