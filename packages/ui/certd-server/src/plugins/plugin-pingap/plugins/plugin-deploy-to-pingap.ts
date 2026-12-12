import { AbstractTaskPlugin, IsTaskPlugin, pluginGroups, RunStrategy, TaskInput } from "@certd/pipeline";
import { CertApplyPluginNames, CertInfo } from "@certd/plugin-cert";
import { createCertDomainGetterInputDefine } from "@certd/plugin-lib";
import { PingapAccess } from "../access.js";

/**
 * 将 Certd 申请的证书写入 PingAP 的证书配置。
 *
 * PingAP 把证书保存在配置文件的 `[certificates.<名称>]` 段，管理 API 为
 * `/api/configs/certificate/<名称>`。写入后开启 `--autoreload` 会热加载。
 */
@IsTaskPlugin({
  name: "PingapDeploy",
  title: "PingAP更新证书",
  desc: "通过 PingAP 管理 API 创建或更新证书条目；不写 domains 时由 PingAP 从证书自动解析",
  icon: "mdi:certificate-outline",
  group: pluginGroups.panel.key,
  default: {
    strategy: {
      runStrategy: RunStrategy.SkipWhenSucceed,
    },
  },
  i18n: {
    "en-US": {
      title: "PingAP Deploy Certificate",
      desc: "Create or update a certificate entry through the PingAP admin API. PingAP resolves domains from the certificate when domains is omitted.",
    },
  },
})
export class PingapDeploy extends AbstractTaskPlugin {
  @TaskInput({
    title: "域名证书",
    helper: "请选择前置任务产出的证书",
    required: true,
    component: {
      name: "output-selector",
      vModel: "modelValue",
      from: [...CertApplyPluginNames],
    },
  })
  cert!: CertInfo;

  @TaskInput(createCertDomainGetterInputDefine({ props: { required: false } }))
  certDomains!: string[];

  @TaskInput({
    title: "PingAP 授权",
    helper: "选择 PingAP 管理端授权，没有则先去「授权管理」创建",
    required: true,
    component: {
      name: "access-selector",
      vModel: "accessId",
      type: "pingap",
    },
  })
  accessId!: string;

  @TaskInput({
    title: "PingAP 证书条目",
    helper: "对应配置中的 [certificates.<名称>]；选择已有条目或直接输入新名称",
    required: true,
    component: {
      name: "remote-auto-complete",
      vModel: "value",
      action: PingapDeploy.prototype.onGetCertOptions.name,
      watches: ["accessId"],
    },
  })
  certName!: string;

  @TaskInput({
    title: "清空显式域名",
    helper: "新版 PingAP 在 domains 为空时会从证书自动解析；旧条目若已写入 domains，可开启此项清空。条目有意限制服务域名时请勿开启",
    required: false,
    component: {
      name: "a-switch",
      vModel: "checked",
    },
  })
  clearDomains = false;

  async onGetCertOptions(): Promise<Array<{ label: string; value: string }>> {
    const access = await this.getAccess<PingapAccess>(this.accessId);
    const all = await access.listCertificates();
    return Object.keys(all)
      .sort()
      .map(name => {
        const conf = all[name] || {};
        const domains = conf.domains || "自动解析";
        return { label: `${name}（${domains}）`, value: name };
      });
  }

  async execute(): Promise<void | string> {
    const crt = this.cert && this.cert.crt;
    const key = this.cert && this.cert.key;
    if (!crt || !key) {
      throw new Error("没有获取到证书内容，请检查「域名证书」是否选择了前置证书任务");
    }

    const access = await this.getAccess<PingapAccess>(this.accessId);
    const name = String(this.certName || "").trim();
    if (!name) {
      throw new Error("请填写 PingAP 证书条目名称（对应配置中的 [certificates.<名称>]）");
    }

    const existing = await access.getCertificate(name);
    if (existing && existing.is_ca === true) {
      throw new Error(`PingAP 证书条目「${name}」是 CA 证书（is_ca=true），不能写入站点证书，请改用其他条目名称`);
    }
    if (existing && existing.acme) {
      this.logger.warn(
        `证书条目「${name}」配置了 acme=${existing.acme}，PingAP 的 ACME 续期会覆盖本插件写入的证书；如需由 Certd 长期托管，请在 PingAP 中移除该条目的 acme 配置`
      );
    }

    const conf: Record<string, any> = Object.assign({}, existing || {}, {
      tls_cert: crt,
      tls_key: key,
    });
    if (!existing) {
      conf.remark = "由 Certd 自动更新";
    }
    if (this.clearDomains === true) {
      delete conf.domains;
    }

    const contentUnchanged = existing && existing.tls_cert === crt && existing.tls_key === key;
    const domainsNeedClear = this.clearDomains === true && existing && existing.domains != null;

    if (contentUnchanged && !domainsNeedClear) {
      this.logger.info(`PingAP 证书条目「${name}」内容未变化，跳过更新`);
      return "skip";
    }

    if (this.clearDomains === true) {
      this.logger.info(`已清空证书条目「${name}」的显式 domains，PingAP 将按证书自动解析域名`);
    } else if (existing && existing.domains) {
      this.logger.info(
        `证书条目「${name}」显式配置了 domains=${existing.domains}，保持不变；如需改为自动解析请开启「清空显式域名」`
      );
    } else {
      this.logger.info(`证书条目「${name}」未配置 domains，PingAP 将按证书自动解析域名`);
    }

    this.logger.info(`${existing ? "更新" : "创建"} PingAP 证书条目「${name}」`);
    await access.saveCertificate(name, conf);
    this.logger.info(`PingAP 证书条目「${name}」已写入；开启 --autoreload 时会立即热加载生效，否则需重启 PingAP`);
  }
}

new PingapDeploy();
