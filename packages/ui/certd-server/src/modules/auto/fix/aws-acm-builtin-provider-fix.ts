import { logger } from "@certd/basic";
import { AWS_ACM_BUILTIN_PROVIDER, CustomAcmeProvider, SysSettingsService } from "@certd/lib-server";
import { Inject, Provide, Scope, ScopeEnum } from "@midwayjs/core";

/**
 * 已升级实例补入内置颁发机构 AWS ACM：
 * 颁发机构列表在首次读取后整体保存到数据库，代码中新增的内置项不会自动出现，因此由一次性修复补入。
 * 标识 awsacm 由内置 AWS ACM 专用：已存在同标识的自定义颁发机构时转为内置项，
 * 只保留标题、反向代理与启用状态；原 Directory URL 等配置可能带有凭据性质的参数，不写入日志。
 */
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
        providers[existingIndex] = this.convertToBuiltIn(existing);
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

  /**
   * 原条目的 directoryUrl、strictResourceOrigin、maxRedirects、allowPrivateNetworks 等字段转为内置项后在设置页不可编辑，
   * 保留会让它比全新安装的内置项宽松，所以只带上标题、反向代理与启用状态。
   */
  private convertToBuiltIn(existing: CustomAcmeProvider): CustomAcmeProvider {
    const converted: CustomAcmeProvider = { ...AWS_ACM_BUILTIN_PROVIDER };
    if (existing.title) {
      converted.title = existing.title;
    }
    if (existing.reverseProxy !== undefined) {
      converted.reverseProxy = existing.reverseProxy;
    }
    if (existing.enabled !== undefined) {
      converted.enabled = existing.enabled;
    }
    return converted;
  }
}
