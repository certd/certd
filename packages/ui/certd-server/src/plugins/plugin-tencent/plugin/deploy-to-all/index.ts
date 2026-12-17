import { AbstractTaskPlugin, IsTaskPlugin, pluginGroups, RunStrategy, TaskInput } from "@certd/pipeline";
import { CertApplyPluginNames, CertInfo } from "@certd/plugin-cert";
import { createCertDomainGetterInputDefine } from "@certd/plugin-lib";
import dayjs from "dayjs";
import { TencentSslClient } from "../../../plugin-lib/tencent/index.js";

@IsTaskPlugin({
  name: "DeployCertToTencentAll",
  title: "腾讯云-部署证书到任意云资源",
  needPlus: false,
  icon: "svg:icon-tencentcloud",
  group: pluginGroups.tencent.key,
  desc: "支持负载均衡、CDN、DDoS、直播、点播、Web应用防火墙、API网关、TEO、容器服务、对象存储、轻应用服务器、云原生微服务、云开发",
  i18n: {
    "en-US": {
      title: "Tencent-Deploy Certificate to Any Cloud Resource",
      desc: "Deploy a certificate to a Tencent Cloud resource.",
    },
  },
  dependPlugins: {
    "access:tencent": "*",
  },
  default: {
    strategy: {
      runStrategy: RunStrategy.SkipWhenSucceed,
    },
  },
})
export class DeployCertToTencentAll extends AbstractTaskPlugin {
  /**
   * AccessProvider的key,或者一个包含access的具体的对象
   */
  @TaskInput({
    title: "Access授权",
    helper: "access授权",
    component: {
      name: "access-selector",
      type: "tencent",
    },
    required: true,
  })
  accessId!: string;

  @TaskInput({
    title: "证书",
    helper: '请选择"证书申请任务"或“上传证书到腾讯云”前置任务的输出',
    component: {
      name: "output-selector",
      from: [...CertApplyPluginNames, "UploadCertToTencent"],
    },
    required: true,
  })
  tencentCertId!: string | CertInfo;

  @TaskInput(
    createCertDomainGetterInputDefine({
      certInputKey: "tencentCertId",
      props: {
        required: false,
      },
    })
  )
  certDomains!: string[];

  @TaskInput({
    title: "资源类型",
    component: {
      name: "a-select",
      vModel: "value",
      allowClear: true,
      //- clb
      // - cdn
      // - ddos
      // - live
      // - vod
      // - waf
      // - apigateway
      // - teo
      // - tke
      // - cos
      // - lighthouse
      // - tse
      // - tcb
      options: [
        { value: "clb", label: "负载均衡(CLB)" },
        { value: "alb", label: "应用型负载均衡(ALB)" },
        { value: "cdn", label: "CDN" },
        { value: "ddos", label: "DDoS" },
        { value: "live", label: "直播" },
        { value: "vod", label: "点播" },
        { value: "waf", label: "Web应用防火墙" },
        { value: "apigateway", label: "API网关" },
        { value: "teo", label: "TEO" },
        { value: "tke", label: "容器服务" },
        { value: "cos", label: "对象存储" },
        { value: "lighthouse", label: "轻应用服务器" },
        { value: "tse", label: "云原生微服务" },
        { value: "tcb", label: "云开发" },
      ],
    },
    helper: "负载均衡(CLB)实例格式：lb-xxx|lbl-xxx；应用型负载均衡(ALB)实例格式：alb-xxx|lst-xxx",
    required: true,
  })
  resourceType!: string;

  @TaskInput({
    title: "Region",
    component: {
      name: "a-input",
      vModel: "value",
      allowClear: true,
    },
    helper: "当云资源类型传入clb、alb、waf、apigateway、cos、lighthouse、tke、tse、tcb 时，公共参数Region必传。[参考文档](https://cloud.tencent.com/document/product/400/91667)",
  })
  region!: string;

  @TaskInput({
    title: "云资源实例Id列表",
    component: {
      name: "a-select",
      vModel: "value",
      open: false,
      mode: "tags",
    },
    helper: "CLB：lb-xxx|lbl-xxx（开启SNI可追加 |域名）；ALB：alb-xxx|lst-xxx。[参考文档](https://cloud.tencent.com/document/product/400/91667)",
  })
  instanceIdList!: string[];

  @TaskInput({
    title: "ALB部署证书类型",
    value: "default",
    component: {
      name: "a-select",
      vModel: "value",
      options: [
        { label: "默认证书", value: "default" },
        { label: "扩展证书", value: "extension" },
      ],
    },
    helper: "仅 ALB 生效：默认证书替换监听器的默认证书；扩展证书保留默认证书并追加绑定",
    required: true,
  })
  deployType = "default";

  @TaskInput({
    title: "是否清理过期证书",
    value: true,
    component: {
      name: "a-switch",
      vModel: "checked",
    },
    helper: "仅 ALB 生效：部署前解绑监听器上已过期的扩展证书",
    required: true,
  })
  clearExpiredCert!: boolean;

  async onInstance() {}
  async execute(): Promise<void> {
    const access = await this.getAccess(this.accessId);

    let certId: string = null;
    if (typeof this.tencentCertId === "string") {
      certId = this.tencentCertId as string;
    } else if (this.tencentCertId && typeof this.tencentCertId === "object") {
      certId = await this.uploadToTencent(access, this.tencentCertId as CertInfo);
    } else {
      throw new Error("无效的证书输入类型");
    }

    const instanceIds = Array.isArray(this.instanceIdList) ? this.instanceIdList : [];
    const albIds: string[] = [];
    const otherIds: string[] = [];
    for (const instanceId of instanceIds) {
      if (this.isAlbInstanceId(instanceId)) {
        albIds.push(instanceId);
      } else {
        otherIds.push(instanceId);
      }
    }
    if (this.resourceType === "alb" && otherIds.length > 0) {
      throw new Error(`资源类型为 ALB，但存在非 ALB 实例ID：${otherIds.join(",")}`);
    }
    if (albIds.length > 0) {
      if (this.resourceType !== "alb") {
        this.logger.info("检测到 ALB 实例，自动切换为 ALB 证书部署");
      }
      await this.deployAlb(access, certId, albIds);
    }
    if (otherIds.length > 0) {
      const sdk = await (this as any).importRuntime("tencentcloud-sdk-nodejs/tencentcloud/services/ssl/v20191205/index.js");
      const Client = sdk.v20191205.Client;
      const client = new Client({
        credential: {
          secretId: access.secretId,
          secretKey: access.secretKey,
        },
        region: this.region,
        profile: {
          httpProfile: {
            endpoint: `ssl.${access.intlDomain()}tencentcloudapi.com`,
          },
        },
      });
      const params = {
        CertificateId: certId,
        ResourceType: this.resourceType,
        InstanceIdList: otherIds,
        IsCache: 0,
      };
      const res = await client.DeployCertificateInstance(params);
      this.checkRet(res);
      this.logger.info("部署成功,等待5s:", JSON.stringify(res));
      await this.ctx.utils.sleep(5000);
    }
  }

  private isAlbInstanceId(instanceId: string) {
    const value = String(instanceId || "").trim();
    return value.startsWith("alb-") || value.includes("|lst-") || value.startsWith("lst-");
  }

  private parseAlbInstanceId(instanceId: string) {
    const parts = String(instanceId || "")
      .trim()
      .split("|")
      .map(item => item.trim());
    if (parts.length !== 2 || !parts[0].startsWith("alb-") || !parts[1].startsWith("lst-")) {
      throw new Error(`ALB 实例ID格式错误：${instanceId}，请使用 alb-xxx|lst-xxx`);
    }
    return {
      loadBalancerId: parts[0],
      listenerId: parts[1],
    };
  }

  private async deployAlb(access: any, certId: string, instanceIds: string[]) {
    if (!this.region) {
      throw new Error("ALB 部署需要填写 Region");
    }
    const sdk = await (this as any).importRuntime("tencentcloud-sdk-nodejs/tencentcloud/services/alb/v20251030/index.js");
    const Client = sdk.v20251030.Client;
    const client = new Client({
      credential: {
        secretId: access.secretId,
        secretKey: access.secretKey,
      },
      region: this.region,
      profile: {
        httpProfile: {
          endpoint: `alb.${access.intlDomain()}tencentcloudapi.com`,
        },
      },
    });

    const sslClient = this.clearExpiredCert === true ? new TencentSslClient({ access, logger: this.logger }) : null;
    for (const instanceId of instanceIds) {
      const { loadBalancerId, listenerId } = this.parseAlbInstanceId(instanceId);
      const certificates = await this.getListenerCertificates(client, loadBalancerId, listenerId);
      let activeCertificates = certificates;
      if (sslClient) {
        try {
          activeCertificates = await this.clearExpiredAlbCertificates(client, sslClient, loadBalancerId, listenerId, certificates);
        } catch (e) {
          this.logger.error(`清理ALB监听器过期证书失败: loadBalancerId=${loadBalancerId}, listenerId=${listenerId}`, e);
        }
      }
      const certificateIds = this.buildAlbCertificateIds(activeCertificates, certId);
      const res = await client.ModifyListenerAttributes({
        LoadBalancerId: loadBalancerId,
        ListenerId: listenerId,
        CertificateIds: certificateIds,
      });
      this.checkRet(res);
      this.logger.info(`ALB证书部署成功: loadBalancerId=${loadBalancerId}, listenerId=${listenerId}, certId=${certId}`);
    }
  }

  private buildAlbCertificateIds(certificates: any[], certId: string) {
    const extraCertificateIds = certificates
      .filter((item: any) => !item.IsDefault && item.CertificateId)
      .map((item: any) => item.CertificateId);
    if (this.deployType === "extension") {
      const defaultCertificate = certificates.find((item: any) => item.IsDefault && item.CertificateId);
      if (!defaultCertificate) {
        throw new Error("ALB监听器没有默认证书，无法部署扩展证书");
      }
      return this.uniqueCertificateIds([defaultCertificate.CertificateId, ...extraCertificateIds, certId]);
    }
    return this.uniqueCertificateIds([certId, ...extraCertificateIds]);
  }

  private uniqueCertificateIds(certificateIds: string[]) {
    return [...new Set(certificateIds.filter(item => Boolean(item)))];
  }

  private async clearExpiredAlbCertificates(
    client: any,
    sslClient: TencentSslClient,
    loadBalancerId: string,
    listenerId: string,
    certificates: any[]
  ) {
    const extraCertificates = certificates.filter((item: any) => !item.IsDefault && item.CertificateId);
    const expiredCertificateIds: string[] = [];
    for (const certificate of extraCertificates) {
      const detail = await sslClient.DescribeCertificate({
        CertificateId: certificate.CertificateId,
      });
      const certEndTime = detail?.CertEndTime;
      if (!certEndTime) {
        continue;
      }
      const expireTime = dayjs(certEndTime);
      if (expireTime.isValid() && expireTime.isBefore(dayjs())) {
        this.logger.info(`ALB监听器证书已过期: loadBalancerId=${loadBalancerId}, listenerId=${listenerId}, certId=${certificate.CertificateId}, CertEndTime=${certEndTime}`);
        expiredCertificateIds.push(certificate.CertificateId);
      }
    }
    if (expiredCertificateIds.length === 0) {
      return certificates;
    }
    const res = await client.DisassociateListenerAdditionalCertificates({
      LoadBalancerId: loadBalancerId,
      ListenerId: listenerId,
      CertificateIds: expiredCertificateIds,
    });
    this.checkRet(res);
    this.logger.info(`ALB监听器过期扩展证书已解绑: loadBalancerId=${loadBalancerId}, listenerId=${listenerId}, certIds=${expiredCertificateIds.join(",")}`);
    const expiredIdSet = new Set(expiredCertificateIds);
    return certificates.filter((item: any) => !expiredIdSet.has(item.CertificateId));
  }

  private async getListenerCertificates(client: any, loadBalancerId: string, listenerId: string) {
    const certificates: any[] = [];
    const seenTokens = new Set<string>();
    let nextToken: string = null;
    while (true) {
      const params: any = {
        LoadBalancerId: loadBalancerId,
        ListenerId: listenerId,
        CertificateType: "SVR",
        MaxResults: 100,
      };
      if (nextToken) {
        params.NextToken = nextToken;
      }
      const certRet = await client.DescribeListenerCertificates(params);
      this.checkRet(certRet);
      if (Array.isArray(certRet.Certificates)) {
        certificates.push(...certRet.Certificates);
      }
      nextToken = certRet.NextToken;
      if (!nextToken || seenTokens.has(nextToken)) {
        break;
      }
      seenTokens.add(nextToken);
    }
    return certificates;
  }

  checkRet(ret: any) {
    if (!ret || ret.Error) {
      throw new Error("执行失败：" + ret.Error.Code + "," + ret.Error.Message);
    }
  }

  private async uploadToTencent(access: any, cert: CertInfo) {
    const sslClient = new TencentSslClient({
      access,
      logger: this.logger,
    });

    return await sslClient.uploadToTencent({
      certName: this.appendTimeSuffix("certd"),
      cert: cert,
    });
  }
}
