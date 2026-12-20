import { IServiceGetter } from "@certd/pipeline";
import { ApplicationContext, IMidwayContainer, Provide, Scope, ScopeEnum } from "@midwayjs/core";
import { AccessGetter, AccessService } from "@certd/lib-server";
import { CnameProxyService } from "./cname-proxy-service.js";
import { NotificationGetter } from "./notification-getter.js";
import { NotificationService } from "../notification-service.js";
import { CnameRecordService } from "../../../cname/service/cname-record-service.js";
import { SubDomainsGetter } from "./sub-domain-getter.js";
import { DomainVerifierGetter } from "./domain-verifier-getter.js";
import { DomainService } from "../../../cert/service/domain-service.js";
import { SubDomainService } from "../sub-domain-service.js";
import { CertInfoGetter } from "./cert-info-getter.js";
import { CertInfoService } from "../../../monitor/index.js";
import { ICertInfoGetter } from "@certd/plugin-lib";
import { CnameProviderService } from "../../../cname/service/cname-provider-service.js";
import { LocalCaGetter } from "../../../local-ca/service/local-ca-getter.js";
import { LocalCaSignerGetter } from "../../../local-ca/service/local-ca-signer-getter.js";
import { LocalCaService } from "../../../local-ca/service/local-ca-service.js";
import { DbAdapter } from "../../../db/index.js";
import type { DbBackupSigningService } from "../../../db/backup/signing-service.js";

const serviceNames = ["ocrService", "certInfoService", "customAcmeProviderService"];
// 服务端能力注册表，不信任插件自声明；插件类型由服务端流水线步骤定义产生
const PLUGIN_CAPABILITIES: Record<string, string[]> = {
  CertApplyLocalCa: ["local-ca.read", "local-ca.sign"],
  // 本地CA账号注册只读取 internalToken 通过 only-local 门禁，不授予签发或私钥能力
  acmeAccount: ["local-ca.read"],
  DBBackupPlugin: ["database.backup.read-config", "database.backup.sign"],
};
export class TaskServiceGetter implements IServiceGetter {
  private userId: number;
  private projectId: number;
  private appCtx: IMidwayContainer;
  private pluginType?: string;
  constructor(userId: number, projectId: number, appCtx: IMidwayContainer, pluginType?: string) {
    this.userId = userId;
    this.projectId = projectId;
    this.appCtx = appCtx;
    this.pluginType = pluginType;
  }
  forPlugin(pluginType: string): IServiceGetter {
    return new TaskServiceGetter(this.userId, this.projectId, this.appCtx, pluginType);
  }
  private hasCapability(capability: string): boolean {
    return PLUGIN_CAPABILITIES[this.pluginType || ""]?.includes(capability) === true;
  }
  async get<T>(serviceName: string): Promise<T> {
    if (serviceName === "subDomainsGetter") {
      return (await this.getSubDomainsGetter()) as T;
    }
    if (serviceName === "accessService") {
      return (await this.getAccessService()) as T;
    } else if (serviceName === "cnameProxyService") {
      return (await this.getCnameProxyService()) as T;
    } else if (serviceName === "notificationService") {
      return (await this.getNotificationService()) as T;
    } else if (serviceName === "domainVerifierGetter") {
      return (await this.getDomainVerifierGetter()) as T;
    } else if (serviceName === "certInfoGetter") {
      return (await this.getCertInfoGetter()) as T;
    } else if (serviceName === "localCaGetter") {
      if (!this.hasCapability("local-ca.read")) {
        throw new Error(`插件 ${this.pluginType || "unknown"} 无权获取本地CA读取能力`);
      }
      return (await this.getLocalCaGetter()) as T;
    } else if (serviceName === "dbBackupConfig") {
      if (!this.hasCapability("database.backup.read-config")) {
        throw new Error(`插件 ${this.pluginType || "unknown"} 无权获取数据库备份配置`);
      }
      const dbAdapter: DbAdapter = await this.appCtx.getAsync("dbAdapter");
      return dbAdapter.getBackupConfig() as T;
    } else if (serviceName === "dbBackupSigner") {
      if (!this.hasCapability("database.backup.sign")) {
        throw new Error(`插件 ${this.pluginType || "unknown"} 无权获取数据库备份签名能力`);
      }
      const signingService = (await this.appCtx.getAsync("dbBackupSigningService")) as DbBackupSigningService;
      return {
        signManifest: signingService.signManifest.bind(signingService),
      } as T;
    } else if (serviceName === "localCaSignerGetter") {
      if (!this.hasCapability("local-ca.sign")) {
        throw new Error(`插件 ${this.pluginType || "unknown"} 无权获取本地CA签发能力`);
      }
      return (await this.getLocalCaSignerGetter()) as T;
    } else {
      if (!serviceNames.includes(serviceName)) {
        throw new Error(`${serviceName} not in whitelist`);
      }
      const service = await this.appCtx.getAsync(serviceName);
      if (!service) {
        throw new Error(`${serviceName} not found`);
      }
      return service as T;
    }
  }

  async getSubDomainsGetter(): Promise<SubDomainsGetter> {
    const subDomainsService: SubDomainService = await this.appCtx.getAsync("subDomainService");
    const domainService: DomainService = await this.appCtx.getAsync("domainService");
    const cnameProviderService: CnameProviderService = await this.appCtx.getAsync("cnameProviderService");
    return new SubDomainsGetter(this.userId, this.projectId, subDomainsService, domainService, cnameProviderService);
  }

  async getCertInfoGetter(): Promise<ICertInfoGetter> {
    const certInfoService: CertInfoService = await this.appCtx.getAsync("certInfoService");
    return new CertInfoGetter(this.userId, this.projectId, certInfoService);
  }

  async getLocalCaGetter(): Promise<LocalCaGetter> {
    if (!this.hasCapability("local-ca.read")) {
      throw new Error(`插件 ${this.pluginType || "unknown"} 无权获取本地CA读取能力`);
    }
    const localCaService: LocalCaService = await this.appCtx.getAsync("localCaService");
    return new LocalCaGetter(this.userId, this.projectId, localCaService);
  }

  async getLocalCaSignerGetter(): Promise<LocalCaSignerGetter> {
    if (!this.hasCapability("local-ca.sign")) {
      throw new Error(`插件 ${this.pluginType || "unknown"} 无权获取本地CA签发能力`);
    }
    const localCaService: LocalCaService = await this.appCtx.getAsync("localCaService");
    return new LocalCaSignerGetter(this.userId, this.projectId, localCaService);
  }

  async getAccessService(): Promise<AccessGetter> {
    const accessService: AccessService = await this.appCtx.getAsync("accessService");
    const getAccessById = accessService.getById.bind(accessService);
    return new AccessGetter(this.userId, this.projectId, getAccessById);
  }

  async getCnameProxyService(): Promise<CnameProxyService> {
    const cnameRecordService: CnameRecordService = await this.appCtx.getAsync("cnameRecordService");
    return new CnameProxyService(this.userId, this.projectId, cnameRecordService.getWithAccessByDomain.bind(cnameRecordService));
  }

  async getNotificationService(): Promise<NotificationGetter> {
    const notificationService: NotificationService = await this.appCtx.getAsync("notificationService");
    return new NotificationGetter(this.userId, this.projectId, notificationService);
  }

  async getDomainVerifierGetter(): Promise<DomainVerifierGetter> {
    const domainService: DomainService = await this.appCtx.getAsync("domainService");
    return new DomainVerifierGetter(this.userId, this.projectId, domainService);
  }
}
/** 传给插件/外部回调时仅暴露get，避免调用forPlugin自我提升或访问appCtx */
export function restrictServiceGetter(getter: IServiceGetter): IServiceGetter {
  return { get: getter.get.bind(getter) };
}

@Provide()
@Scope(ScopeEnum.Request, { allowDowngrade: true })
export class TaskServiceBuilder {
  @ApplicationContext()
  appCtx: IMidwayContainer;

  create(req: TaskServiceCreateReq) {
    const userId = req.userId;
    const projectId = req.projectId;
    return new TaskServiceGetter(userId, projectId, this.appCtx, req.pluginType);
  }
}

export type TaskServiceCreateReq = {
  userId: number;
  projectId?: number;
  pluginType?: string;
};
