import { BaseSettings } from "@certd/lib-server";

export type TwoFactorAuthenticator = {
  enabled: boolean;
  secret?: string;
  type?: string;
  verified?: boolean;
};

export class UserTwoFactorSetting extends BaseSettings {
  static __title__ = "用户多重认证设置";
  static __key__ = "user.two.factor";
  static __private__ = true; // 私有设置，不允许在通用的/get /save 中访问

  authenticator: TwoFactorAuthenticator = {
    enabled: false,
    verified: false,
  };

  loginEnabled = true;
}

export class UserSiteMonitorSetting extends BaseSettings {
  static __title__ = "站点监控设置";
  static __key__ = "user.site.monitor";
  static __private__ = false;

  notificationId?: number = 0;
  cron?: string = undefined;
  retryTimes?: number = 3;
  dnsServer?: string[] = undefined;
  certValidDays?: number = 14;
}

export class UserDomainMonitorSetting extends BaseSettings {
  static __title__ = "域名到期监控设置";
  static __key__ = "user.domain.monitor";
  static __private__ = false;

  enabled?: boolean = false;
  notificationId?: number = 0;
  cron?: string = undefined;
  willExpireDays?: number = 30;
}

export class UserEmailSetting extends BaseSettings {
  static __title__ = "用户邮箱设置";
  static __key__ = "user.email";
  static __private__ = false;

  list: string[] = [];
}

export class UserGrantSetting extends BaseSettings {
  static __title__ = "用户授权设置";
  static __key__ = "user.grant";
  static __private__ = false;

  allowAdminViewCerts = false;
}

export class UserStatisticSetting extends BaseSettings {
  static __title__ = "用户累计统计";
  static __key__ = "user.statistic";
  static __private__ = false;

  genCertCount = {
    singleDomainCertCount: 0,
    multiDomainCertCount: 0,
    wildcardCertCount: 0,
    totalPipelineRuns: 0,
  };
}

export type UserStatisticField = `genCertCount.${keyof UserStatisticSetting["genCertCount"]}`;

export class UserPreferencesSetting extends BaseSettings {
  static __title__ = "用户偏好设置";
  static __key__ = "user.preferences";
  static __private__ = false;

  /** 偏好差异配置（相对默认值），与前端 diffPreference 结构一致 */
  preferences: Record<string, any> = {};
}

export class UserDomainImportSetting extends BaseSettings {
  static __title__ = "用户域名导入设置";
  static __key__ = "user.domain.import";
  static __private__ = false;

  domainImportList: { dnsProviderType: string; dnsProviderAccessId: number; key: string; title: string; icon?: string }[];
}

export class UserSiteInfoImportSetting extends BaseSettings {
  static __title__ = "用户站点证书监控导入设置";
  static __key__ = "user.siteInfo.import";
  static __private__ = false;

  siteInfoImportList: { dnsProviderType: string; dnsProviderAccessId: number; key: string; title: string; icon?: string; groupId?: number }[];
}

type UserSettingsModelMetadata = {
  __key__?: string;
  __private__?: boolean; // 是否为私有设置，true = 不允许在通用的/get /save 中访问，必须专用api访问
};

const userSettingsModels: UserSettingsModelMetadata[] = [
  UserTwoFactorSetting,
  UserSiteMonitorSetting,
  UserDomainMonitorSetting,
  UserEmailSetting,
  UserGrantSetting,
  UserStatisticSetting,
  UserPreferencesSetting,
  UserDomainImportSetting,
  UserSiteInfoImportSetting,
];

export function isPrivateUserSetting(key: string): boolean {
  const settingModel = userSettingsModels.find(model => model.__key__ === key);
  return settingModel?.__private__ === true;
}
