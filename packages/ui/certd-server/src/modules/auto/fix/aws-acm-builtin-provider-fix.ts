import { logger } from "@certd/basic";
import { AWS_ACM_BUILTIN_PROVIDER, CustomAcmeProvider, SysSettingsService } from "@certd/lib-server";
import { Inject, Provide, Scope, ScopeEnum } from "@midwayjs/core";

/** 已升级实例补入内置 AWS ACM；若已存在同名自定义条目则原位转为内置项（仅保留标题/反代/启用状态，日志不输出原地址） */
@Provide()
@Scope(ScopeEnum.Request, { allowDowngrade: true })
export class AwsAcmBuiltinProviderFix {
  @Inject()
  sysSettingsService: SysSettingsService;

  async init() {
    try {
      const privateSetting = await this.sysSettingsService.getPrivateSettings();
      const providers: CustomAcmeProvider[] = privateSetting.customAcmeProviders || [];
      const existingIndex = providers.findIndex(item => item.sslProvider === AWS_ACM_BUILTIN_PROVIDER.sslProvider);
      if (existingIndex >= 0) {
        const existing = providers[existingIndex];
        if (existing.builtIn === true) {
          return true;
        }
        // 原条目的 directoryUrl 与放宽安全开关转为内置项后不可编辑，不保留
        const converted: CustomAcmeProvider = { ...AWS_ACM_BUILTIN_PROVIDER };
        if (existing.title) converted.title = existing.title;
        if (existing.reverseProxy !== undefined) converted.reverseProxy = existing.reverseProxy;
        if (existing.enabled !== undefined) converted.enabled = existing.enabled;
        providers[existingIndex] = converted;
        logger.warn(`颁发机构标识 ${AWS_ACM_BUILTIN_PROVIDER.sslProvider} 已由内置 AWS ACM 使用，原自定义ACME条目已转为内置项`);
      } else {
        const stagingIndex = providers.findIndex(item => item.sslProvider === "letsencrypt_staging");
        if (stagingIndex >= 0) {
          providers.splice(stagingIndex, 0, { ...AWS_ACM_BUILTIN_PROVIDER });
        } else {
          providers.push({ ...AWS_ACM_BUILTIN_PROVIDER });
        }
        logger.info("内置颁发机构 AWS ACM 已加入颁发机构列表");
      }
      privateSetting.customAcmeProviders = providers;
      await this.sysSettingsService.savePrivateSettings(privateSetting);
      return true;
    } catch (e: any) {
      logger.error("补入内置颁发机构 AWS ACM 失败", e);
      return false;
    }
  }
}
