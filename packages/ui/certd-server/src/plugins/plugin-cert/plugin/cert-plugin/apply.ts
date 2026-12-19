import { IsTaskPlugin, pluginGroups, RunStrategy, TaskInput } from "@certd/pipeline";
import { getDnsPersistIssuer } from "@certd/acme-client";
import { utils } from "@certd/basic";
import { CustomAcmeProvider, NonRetryableException } from "@certd/lib-server";

import { AcmeAccountInfo, AcmeService, DomainsVerifyPlan, DomainVerifyPlan, PrivateKeyType, SSLProvider } from "./acme.js";
import { createDnsProvider, DnsProviderContext, DnsVerifier, DomainVerifiers, HttpVerifier, IDnsProvider, IDomainVerifierGetter, ISubDomainsGetter, createRemoteSelectInputDefine } from "@certd/plugin-lib";
import { CertReader } from "@certd/plugin-lib";
import { CertApplyBasePlugin } from "./base.js";
import { isPrivateKeyCompatible } from "./cert-key-reuse.js";
import { AWS_ACM_LINKS, AWS_ACM_SSL_PROVIDER, checkAccountMatchesSslProvider, getSslProviderFeature, PRE_VALIDATED_CHALLENGE_TYPE, SslProviderFeature } from "./ssl-provider-features.js";
import { GoogleClient } from "../../libs/google.js";
import { EabAccess } from "../../access/index.js";
import { DomainParser } from "@certd/plugin-lib";
import { ossClientFactory } from "../../../plugin-lib/oss/factory.js";
import { merge } from "lodash-es";

export type CnameRecordInput = {
  id: number;
  status: string;
};

export type HttpRecordInput = {
  domain: string;
  httpUploaderType: string;
  httpUploaderAccess: number;
  httpUploadRootDir: string;
};
export type DnsPersistRecordInput = {
  domain: string;
  status?: string;
  hostRecord?: string;
  recordValue?: string;
  accountUri?: string;
};
export type DomainVerifyPlanInput = {
  domain: string;
  type: "cname" | "dns" | "http" | "dns-persist";
  dnsProviderType?: string;
  dnsProviderAccessType?: string;
  dnsProviderAccessId?: number;
  cnameVerifyPlan?: Record<string, CnameRecordInput>;
  httpVerifyPlan?: Record<string, HttpRecordInput>;
  dnsPersistVerifyPlan?: Record<string, DnsPersistRecordInput>;
};
export type DomainsVerifyPlanInput = {
  [key: string]: DomainVerifyPlanInput;
};

const preferredChainConfigs = {
  letsencrypt: {
    helper: "如无特殊需求保持默认即可",
    options: [
      { value: "ISRG Root X1", label: "ISRG Root X1" },
      { value: "ISRG Root X2", label: "ISRG Root X2" },
    ],
  },
  google: {
    helper: "GlobalSign 提供对老旧设备更好的兼容性，但证书链会变长",
    options: [
      { value: "GTS Root R1", label: "GTS Root R1" },
      { value: "GlobalSign", label: "GlobalSign" },
    ],
  },
} as const;

const preferredChainSupportedProviders = Object.keys(preferredChainConfigs);
const CERT_APPLY_RETRY_DELAY_MS = 30_000;

/**
 * 域名验证方式说明中的预验证条目；本地 CA 继承这段说明时整段去掉（它不提供预验证）
 */
export const PRE_VALIDATED_CHALLENGE_HELPER = `7.  <b>预验证（仅 AWS ACM）</b>：颁发机构为 AWS ACM 时自动使用且不可更改，无需配置 DNS 授权。需要先在 AWS ACM 中为域名创建 ACME 域名验证并等待其状态变为 VALID（Certd 不会代为完成），验证范围（精确域名、子域名、泛域名）须覆盖待申请的域名，验证用的 CNAME 记录须一直保留
[AWS ACM ACME 域名验证文档](${AWS_ACM_LINKS.domainValidationDoc})
[AWS ACM 控制台](${AWS_ACM_LINKS.console})
`;

/**
 * 颁发机构、加密算法、检查解析重试次数说明中的 AWS ACM 条目；本地 CA 继承这些说明时去掉（它不使用 AWS ACM）
 */
export const AWS_ACM_SSL_PROVIDER_HELPER =
  "AWS ACM：通过你在 AWS ACM 创建的 ACME 端点签发公共证书，域名需先在 AWS ACM 中完成预验证，并选择 AWS ACM 的 ACME 账号，[使用说明](https://certd.docmirror.cn/guide/use/aws-acm/)";
export const AWS_ACM_PRIVATE_KEY_TYPE_HELPER = "AWS ACM 仅支持 RSA 2048 与 EC 384，切换到 AWS ACM 时不受支持的算法会改为 RSA 2048";
export const AWS_ACM_CHECK_RETRY_HELPER = "AWS ACM：该值同时决定等待签发结果的查询次数，低于 9 时按 9 处理";

const AWS_ACM_ALLOWED_PRIVATE_KEY_TYPES = getSslProviderFeature(AWS_ACM_SSL_PROVIDER).allowedPrivateKeyTypes;

const preferredChainMergeScript = (() => {
  const configs = JSON.stringify(preferredChainConfigs);
  const supportedProviders = JSON.stringify(preferredChainSupportedProviders);
  const defaultProvider = JSON.stringify(preferredChainSupportedProviders[0]);
  return `
    const chainConfigs = ${configs};
    const supportedProviders = ${supportedProviders};
    const defaultProvider = ${defaultProvider};
    const getConfig = (provider)=> chainConfigs[provider] || chainConfigs[defaultProvider];
    return {
        show: ctx.compute(({form})=> supportedProviders.includes(form.sslProvider)),
        component: {
            options: ctx.compute(({form})=> getConfig(form.sslProvider).options)
        },
        helper: ctx.compute(({form})=> getConfig(form.sslProvider).helper),
        value: ctx.compute(({form})=>{
            const { options } = getConfig(form.sslProvider);
            const allowed = options.map(item=>item.value);
            const current = form.preferredChain;
            if(allowed.includes(current)){
                return current;
            }
            return allowed[0];
        })
    };
  `;
})();

@IsTaskPlugin({
  name: "CertApply",
  title: "证书申请（JS版）",
  icon: "ph:certificate",
  group: pluginGroups.cert.key,
  desc: "免费通配符域名证书申请，支持多个域名打到同一个证书上",
  i18n: {
    "en-US": {
      title: "Request Certificate (JS)",
      desc: "Request free wildcard certificates and include multiple domains in a single certificate.",
      input: {
        version: { title: "Version" },
        domains: {
          title: "Certificate Domains",
          component: { placeholder: "Enter certificate domains or IPs, e.g. foo.com, *.foo.com, *.sub.foo.com, *.bar.com, 123.123.123.123" },
          helper:
            "1. Multiple domains can be included in one certificate, e.g. foo.com, *.foo.com, *.bar.com.\n2. Do not include subdomains already covered by a wildcard, e.g. www.foo.com is covered by *.foo.com.\n3. A wildcard covers only one level: a certificate for *.foo.com does not cover foo.com or xxx.yyy.foo.com.\n4. Enter a domain, press Space, then enter the next one.\n5. If delegated subdomain hosting is configured, [configure the delegated subdomain first](#/certd/pipeline/subDomain).",
        },
        renewDays: { title: "Renewal Window (Days)", helper: "Renew the certificate when it expires within this many days. The pipeline does not run automatically by default; schedule it to run daily." },
        forceUpdate: { title: "Force Renewal" },
        challengeType: {
          title: "Domain Validation Method",
          optionsMapping: {
            dns: "Direct DNS Validation",
            "dns-persist": "Persistent DNS Validation",
            cname: "CNAME Proxy Validation",
            http: "HTTP File Validation (required for IP certificates)",
            dnses: "Multiple DNS Providers",
            auto: "Automatic Matching",
            "pre-validated": "Pre-validated (AWS ACM only)",
          },
          helper: `1. Direct DNS: recommended when this system supports your DNS provider.\n2. Persistent DNS: configure an ACME account and a _validation-persist TXT record first; currently supported only for Google certificates.\n3. CNAME proxy: works with any registrar; add the CNAME record on first use and keep it for renewals.\n4. HTTP file: does not support wildcards and requires website file upload; required for IP certificates.\n5. Multiple DNS providers: configure a separate provider or validation method for each domain.\n6. Automatic matching: configure validation methods in Domain Management before use.\n7. Pre-validated (AWS ACM only): used automatically and locked when the certificate authority is AWS ACM; no DNS credentials are needed. Create ACME domain validation for the domains in AWS ACM first and wait until its status is VALID (Certd does not do this for you). The validation scope (exact domain, subdomains, or wildcard) must cover the requested domains, and the validation CNAME record must be kept.\n[AWS ACM ACME domain validation guide](${AWS_ACM_LINKS.domainValidationDoc})\n[AWS ACM console](${AWS_ACM_LINKS.console})`,
        },
        dnsProviderType: { title: "DNS Provider", helper: "Select the platform that hosts your domain's DNS. If it is not listed, use CNAME proxy validation." },
        dnsProviderAccess: { title: "DNS Provider Credentials", helper: "Select credentials for the DNS provider." },
        domainsVerifyPlan: { title: "Domain Validation Configuration", helper: "Configure validation records or upload settings for each domain according to the selected validation method." },
        sslProvider: {
          title: "Certificate Authority",
          helper:
            "Let's Encrypt: easiest to use.\nGoogle: good compatibility; no proxy required.\nSSL.com: free for the apex domain and www only; a CAA record is required.\nAWS ACM: issues public certificates through your AWS ACM ACME endpoint; domains must be pre-validated in AWS ACM and an AWS ACM ACME account is required. [Guide](https://certd.docmirror.cn/guide/use/aws-acm/)\nCustom ACME: configured by an administrator in System Settings > Pipeline Settings.",
        },
        googleCommonEabAccessId: { title: "Google Shared EAB Credentials" },
        googleCommonAcmeAccountAccessId: { title: "Google Shared ACME Account" },
        zerosslCommonEabAccessId: { title: "ZeroSSL Shared EAB Credentials" },
        zerosslCommonAcmeAccountAccessId: { title: "ZeroSSL Shared ACME Account" },
        sslcomCommonEabAccessId: { title: "SSL.com Shared EAB Credentials" },
        sslcomCommonAcmeAccountAccessId: { title: "SSL.com Shared ACME Account" },
        litesslCommonEabAccessId: { title: "litessl Shared EAB Credentials" },
        litesslCommonAcmeAccountAccessId: { title: "litessl Shared ACME Account" },
        eabAccessId: { title: "EAB Credentials", helper: "Some certificate authorities require EAB credentials. See the provider documentation to create them." },
        acmeAccountAccessId: { title: "ACME Account", helper: "Generate an account locally without external registration: select Add, enter an email, then generate the account." },
        googleAccessId: {
          title: "Google Service Account",
          helper: "For Google, choose either service account credentials or EAB. See the [setup guide](https://certd.docmirror.cn/guide/use/google/). A proxy or an overseas server may be required.",
        },
        privateKeyType: {
          title: "Key Algorithm",
          optionsMapping: { rsa_2048_pkcs1: "RSA 2048 PKCS#1 (Legacy)" },
          helper: "Keep the default unless needed. RSA 2048 PKCS#1 produces a legacy RSA certificate.\nAWS ACM supports only RSA 2048 and EC 384; switching to AWS ACM changes an unsupported algorithm to RSA 2048.",
        },
        reuseKey: { title: "Reuse Previous Private Key", helper: "Reuse the previous certificate private key on renewal to keep the public key unchanged. When enabled, renewals will not rotate the private key; disable this option and renew to rotate the key. Falls back to a new key if the old key is missing, invalid or uses a different algorithm." },
        certProfile: {
          title: "Certificate Profile",
          optionsMapping: { classic: "Classic (classic)", tlsserver: "TLS Server (tlsserver)", shortlived: "Short-lived (shortlived)" },
          helper: "Keep the default unless needed.",
        },
        preferredChain: { title: "Preferred Certificate Chain", helper: "Keep the default unless needed." },
        useProxy: { title: "Use Proxy", helper: "Enable this if the Let's Encrypt or Google ACME endpoint is inaccessible. The system tests connectivity and uses a proxy automatically when needed." },
        reverseProxy: { title: "Custom Reverse Proxy", helper: "Enter the proxy hostname without http://.\nLet's Encrypt target: acme-v02.api.letsencrypt.org\nGoogle target: dv.acme-v02.api.pki.goog" },
        skipLocalVerify: { title: "Skip Local DNS Validation", helper: "Skipping local validation may speed up requests but can increase the chance of failure." },
        maxCheckRetryCount: {
          title: "DNS Propagation Check Retries",
          helper:
            "Number of retries for checking validation records. Increase this if your DNS provider propagates changes slowly.\nAWS ACM: this value also sets how many times the issuance result is polled; values below 9 are treated as 9.",
        },
        waitDnsDiffuseTime: { title: "DNS Propagation Wait (Seconds)", helper: "Wait for DNS changes to propagate. If local validation fails with CNAME validation, try a longer delay such as 5–10 minutes." },
        certApplyRetryCount: { title: "Certificate Request Retries", helper: "Wait 30 seconds before retrying a failed request. Set to 0 to disable retries." },
        pfxPassword: { title: "Certificate Encryption Password", helper: "Choose whether to encrypt PFX and JKS certificates. If omitted, PFX uses an empty password and JKS uses 123456." },
        pfxArgs: {
          title: "PFX Conversion Options",
          optionsMapping: {
            "": "Latest Windows Server compatibility",
            "-macalg SHA1 -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES": "Windows Server 2016 compatibility",
            "-nomac -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES": "Windows Server 2008 compatibility",
          },
          helper: "Options for compatibility with different Windows Server versions.",
        },
      },
      output: { cert: { title: "Domain Certificate" }, certMd5: { title: "Certificate MD5" } },
    },
  },
  default: {
    input: {
      renewDays: 20,
      forceUpdate: false,
    },
    strategy: {
      runStrategy: RunStrategy.AlwaysRun,
    },
  },
})
export class CertApplyPlugin extends CertApplyBasePlugin {
  constructor() {
    super();
    this.version = 1;
  }

  @TaskInput({
    title: "版本",
    value: 2,
    isSys: true,
    show: false,
  })
  version?: number;

  @TaskInput({
    title: "域名验证方式",
    value: "dns",
    component: {
      name: "a-select",
      vModel: "value",
      options: [
        { value: "dns", label: "DNS直接验证" },
        { value: "dns-persist", label: "DNS持久验证" },
        { value: "cname", label: "CNAME代理验证" },
        { value: "http", label: "HTTP文件验证（IP证书只能选它）" },
        { value: "dnses", label: "多DNS提供商" },
        { value: "auto", label: "自动匹配" },
        // 不能手动选择，只由颁发机构切换为 AWS ACM 时联动设置
        { value: PRE_VALIDATED_CHALLENGE_TYPE, label: "预验证（仅 AWS ACM）", disabled: true },
      ],
    },
    mergeScript: `return {
      component: {
        disabled: ctx.compute(({form})=>{
          return form.sslProvider === '${AWS_ACM_SSL_PROVIDER}'
        })
      }
    }
    `,
    required: true,
    helper: `1. <b>DNS直接验证</b>：当域名dns解析已被本系统支持时（即下方DNS解析服务商选项中可选），推荐选择此方式
2.  <b>DNS持久验证</b>：需要先配置ACME账号和_validation-persist持久TXT记录，续期时不再增删DNS记录；当前仅 Google证书 可以申请
3.  <b>CNAME代理验证</b>：支持任何注册商的域名，第一次需要手动添加[CNAME记录](#/certd/cname/record)（如果经常申请失败，建议将DNS服务器修改为阿里云/腾讯云的，然后使用DNS直接验证）
4.  <b>HTTP文件验证</b>：不支持泛域名，需要配置网站文件上传（IP证书必须选它）
5.  <b>多DNS提供商</b>：每个域名可以选择独立的DNS提供商或校验方式
6.  <b>自动匹配</b>：默认需在[域名管理](#/certd/cert/domain)提前配置校验方式；本地CA开启EAB直签时自动跳过
${PRE_VALIDATED_CHALLENGE_HELPER}`,
  })
  challengeType!: string;

  @TaskInput({
    title: "DNS解析服务商",
    component: {
      name: "dns-provider-selector",
    },
    mergeScript: `
    return {
      show: ctx.compute(({form})=>{
          return form.challengeType === 'dns' && form.sslProvider !== '${AWS_ACM_SSL_PROVIDER}'
      }),
      component:{
        onSelectedChange: ctx.compute(({form})=>{
          return ($event)=>{
           form.dnsProviderAccessType = $event.accessType
          }
        }),
        onChange: ctx.compute(({form})=>{
          return ($event)=>{
            form.dnsProviderAccess = null
          }
        }),
      },
    }
    `,
    required: true,
    helper: "您的域名注册商，或者域名的dns服务器属于哪个平台\n如果这里没有，请选择CNAME代理验证",
  })
  dnsProviderType!: string;

  // dns解析授权类型,勿删
  dnsProviderAccessType!: string;

  @TaskInput({
    title: "DNS解析授权",
    component: {
      name: "access-selector",
    },
    required: true,
    helper: "请选择dns解析服务商授权",
    mergeScript: `return {
      component:{
        type: ctx.compute(({form})=>{
            return form.dnsProviderAccessType || form.dnsProviderType
        })
      },
      show: ctx.compute(({form})=>{
          return form.challengeType === 'dns' && form.sslProvider !== '${AWS_ACM_SSL_PROVIDER}'
      })
    }
    `,
  })
  dnsProviderAccess!: number;

  @TaskInput({
    title: "域名验证配置",
    component: {
      name: "domains-verify-plan-editor",
    },
    rules: [{ type: "checkDomainVerifyPlan" }],
    required: true,
    col: {
      span: 24,
    },
    mergeScript: `return {
      component:{
        domains: ctx.compute(({form})=>{
            return form.domains
        }),
        defaultType: ctx.compute(({form})=>{
            return form.challengeType || 'cname'
        }),
        caType: ctx.compute(({form})=>{
            return form.sslProvider
        }),
        acmeAccountAccessId: ctx.compute(({form})=>{
            return form.acmeAccountAccessId
        }),
        commonAcmeAccountAccessId: ctx.compute(({form})=>{
            const key = form.sslProvider + 'CommonAcmeAccountAccessId';
            return form[key]
        })
      },
      show: ctx.compute(({form})=>{
          if (form.sslProvider === '${AWS_ACM_SSL_PROVIDER}') {
            return false
          }
          return form.challengeType === 'cname' ||  form.challengeType === 'http' ||  form.challengeType === 'dnses' || form.challengeType === 'dns-persist'
      }),
      helper: ctx.compute(({form})=>{
          if(form.challengeType === 'cname' ){
              return '请按照上面的提示，给要申请证书的域名添加CNAME记录，添加后，点击验证，验证成功后不要删除记录，申请和续期证书会一直用它'
          }else if (form.challengeType === 'http'){
              return '请按照上面的提示，给每个域名设置文件上传配置，证书申请过程中会上传校验文件到网站根目录文件夹下，请确保该校验文件可以公网http访问到'
          }else if (form.challengeType === 'dnses'){
              return '给每个域名单独配置dns提供商'
          }else if (form.challengeType === 'dns-persist'){
              return '请先创建并校验_validation-persist TXT持久记录，校验成功后才能提交流水线；当前仅 Let\\'s Encrypt 测试环境 可以申请'
          }
      })
    }
    `,
  })
  domainsVerifyPlan!: DomainsVerifyPlanInput;

  @TaskInput(
    createRemoteSelectInputDefine({
      title: "证书颁发机构",
      typeName: "CertApply",
      action: "onSslProviderList",
      single: true,
      value: "letsencrypt",
      emitImmediate: false,
      required: true,
      helper: `Let's Encrypt：申请最简单\nGoogle：大厂光环，兼容性好，无需配置翻墙代理\nSSL.com：仅主域名和www免费,必须设置CAA记录\n${AWS_ACM_SSL_PROVIDER_HELPER}\n自定义ACME：管理员可在「系统设置-流水线设置」中配置`,
      mergeScript: `return {
        component:{
          on: {
            "selectedChange": (scope)=>{
              // 切换颁发机构后，清空已选择的ACME账号，避免账号与颁发机构不匹配
              let form = scope.form || {};
              form = form.input || form.body || form;
              form.acmeAccountAccessId = null
              // 联动只改已有取值，不把用户没填的参数填成别的值（批量修改对话框里空值表示不修改）
              const sslProvider = scope.$event ? scope.$event.value : null
              if (sslProvider === '${AWS_ACM_SSL_PROVIDER}') {
                form.challengeType = '${PRE_VALIDATED_CHALLENGE_TYPE}'
                const allowedKeyTypes = ${JSON.stringify(AWS_ACM_ALLOWED_PRIVATE_KEY_TYPES)}
                if (form.privateKeyType && !allowedKeyTypes.includes(form.privateKeyType)) {
                  form.privateKeyType = 'rsa_2048'
                }
              } else if (form.challengeType === '${PRE_VALIDATED_CHALLENGE_TYPE}') {
                // 离开 AWS ACM 时清空验证方式，由用户重新选择，不写入 dns
                form.challengeType = null
              }
            }
          }
        }
      }
      `,
    })
  )
  sslProvider!: SSLProvider;

  @TaskInput({
    title: "Google公共EAB授权",
    isSys: true,
    show: false,
  })
  googleCommonEabAccessId!: number;

  @TaskInput({
    title: "Google公共ACME账号",
    isSys: true,
    show: false,
  })
  googleCommonAcmeAccountAccessId!: number;

  @TaskInput({
    title: "ZeroSSL公共EAB授权",
    isSys: true,
    show: false,
  })
  zerosslCommonEabAccessId!: number;

  @TaskInput({
    title: "ZeroSSL公共ACME账号",
    isSys: true,
    show: false,
  })
  zerosslCommonAcmeAccountAccessId!: number;

  @TaskInput({
    title: "SSL.com公共EAB授权",
    isSys: true,
    show: false,
  })
  sslcomCommonEabAccessId!: number;

  @TaskInput({
    title: "SSL.com公共ACME账号",
    isSys: true,
    show: false,
  })
  sslcomCommonAcmeAccountAccessId!: number;

  @TaskInput({
    title: "litessl公共EAB授权",
    isSys: true,
    show: false,
  })
  litesslCommonEabAccessId!: number;

  @TaskInput({
    title: "litessl公共ACME账号",
    isSys: true,
    show: false,
  })
  litesslCommonAcmeAccountAccessId!: number;

  @TaskInput({
    title: "EAB授权",
    component: {
      name: "access-selector",
      type: "eab",
    },
    maybeNeed: false,
    required: false,
    helper:
      "需要提供EAB授权" +
      "\nZeroSSL：请前往[zerossl开发者中心](https://app.zerossl.com/developer),生成 'EAB Credentials'" +
      "\nGoogle:请查看[google获取eab帮助文档](https://certd.docmirror.cn/guide/use/google/)，用过一次后会绑定邮箱，后续复用EAB要用同一个邮箱" +
      "\nSSL.com:[SSL.com账号页面](https://secure.ssl.com/account),然后点击api credentials链接，然后点击编辑按钮，查看Secret key和HMAC key" +
      "\nlitessl:[litesslEAB页面](https://freessl.cn/automation/eab-manager),然后点击新增EAB",
    mergeScript: `
    return {
        show: ctx.compute(({form})=>{
          if (form.version === 2) {
            return false
          }
          if(form.acmeAccountAccessId){
            return false
          }
          const commonAcmeKey = form.sslProvider + 'CommonAcmeAccountAccessId';
          if (form[commonAcmeKey]) {
            return false
          }
            return (form.sslProvider === 'zerossl' && !form.zerosslCommonEabAccessId)
            || (form.sslProvider === 'google' && !form.googleCommonEabAccessId)
            || (form.sslProvider === 'sslcom' && !form.sslcomCommonEabAccessId)
            || (form.sslProvider === 'litessl' && !form.litesslCommonEabAccessId)
        })
    }
    `,
  })
  eabAccessId!: number;

  @TaskInput({
    title: "ACME账号",
    component: {
      name: "access-selector",
      type: "acmeAccount",
      defaultSelect: true,
    },
    required: false,
    helper: "直接本地生成，无需外部注册\n点击选择按钮->添加->填写邮箱->生成账号即可",
    mergeScript: `
    return {
        show: ctx.compute(({form})=>{
            const commonKey = form.sslProvider + 'CommonAcmeAccountAccessId';
            if (form[commonKey]) {
              return false
            }
            return !!form.sslProvider
        }),
        component:{
          subtype: ctx.compute(({form})=> form.sslProvider)
        },
        required: ctx.compute(({form})=>{
            const commonKey = form.sslProvider + 'CommonAcmeAccountAccessId';
            if (form[commonKey]) {
              return false
            }
            return form.version === 2
        })
    }
    `,
  })
  acmeAccountAccessId!: number;

  @TaskInput({
    title: "服务账号授权",
    component: {
      name: "access-selector",
      type: "google",
    },
    maybeNeed: false,
    required: false,
    helper: "google服务账号授权与EAB授权选填其中一个，[服务账号授权获取方法](https://certd.docmirror.cn/guide/use/google/)\n服务账号授权需要配置代理或者服务器本身在海外",
    mergeScript: `
    return {
        show: ctx.compute(({form})=>{
            if (form.version === 2) {
              return false
            }
            if(form.acmeAccountAccessId){
              return false
            }
            if(form.googleCommonAcmeAccountAccessId){
              return false
            }
            return form.sslProvider === 'google' && !form.googleCommonEabAccessId
        })
    }
    `,
  })
  googleAccessId!: number;

  @TaskInput({
    title: "加密算法",
    value: "rsa_2048",
    component: {
      name: "a-select",
      vModel: "value",
      options: [
        { value: "rsa_1024", label: "RSA 1024" },
        { value: "rsa_2048", label: "RSA 2048" },
        { value: "rsa_3072", label: "RSA 3072" },
        { value: "rsa_4096", label: "RSA 4096" },
        { value: "rsa_2048_pkcs1", label: "RSA 2048 pkcs1 (旧版)" },
        { value: "ec_256", label: "EC 256" },
        { value: "ec_384", label: "EC 384" },
        // { value: "ec_521", label: "EC 521" },
      ],
    },
    helper: `如无特殊需求，默认即可\n选择RSA 2048 pkcs1可以获得旧版RSA证书\n${AWS_ACM_PRIVATE_KEY_TYPE_HELPER}`,
    maybeNeed: false,
    required: true,
  })
  privateKeyType!: PrivateKeyType;

  @TaskInput({
    title: "复用上次证书私钥",
    value: false,
    component: {
      name: "a-switch",
      vModel: "checked",
    },
    helper: "续期时沿用上次证书私钥，保持公钥不变（类似 certbot --reuse-key）。启用后续期不会自动轮换私钥；如需轮换，请关闭此选项并执行证书更新。旧私钥缺失、损坏或算法不一致时会自动重新生成。",
    order: 101,
    maybeNeed: true,
  })
  reuseKey = false;

  @TaskInput({
    title: "证书配置",
    value: "classic",
    component: {
      name: "a-select",
      vModel: "value",
      options: [
        { value: "classic", label: "经典（classic）" },
        { value: "tlsserver", label: "TLS服务器（tlsserver）" },
        { value: "shortlived", label: "短暂的（shortlived）" },
      ],
    },
    helper: "如无特殊需求，默认即可",
    required: false,
    maybeNeed: true,
    mergeScript: `
    return {
        show: ctx.compute(({form})=>{
            return form.sslProvider === 'letsencrypt'
        })
    }
    `,
  })
  certProfile!: string;

  @TaskInput({
    title: "首选链",
    component: {
      name: "a-select",
      vModel: "value",
      options: preferredChainConfigs.letsencrypt.options,
    },
    helper: preferredChainConfigs.letsencrypt.helper,
    required: false,
    maybeNeed: true,
    mergeScript: preferredChainMergeScript,
  })
  preferredChain!: string;

  @TaskInput({
    title: "使用代理",
    value: false,
    component: {
      name: "a-switch",
      vModel: "checked",
    },
    maybeNeed: true,
    helper: "如果acme-v02.api.letsencrypt.org或dv.acme-v02.api.pki.goog被墙无法访问，请尝试开启此选项\n默认情况会进行测试，如果无法访问，将会自动使用代理",
  })
  useProxy = false;

  @TaskInput({
    title: "自定义反代地址",
    component: {
      placeholder: "google.yourproxy.com",
    },
    maybeNeed: true,
    helper: "填写你的自定义反代地址，不要带http://\nletsencrypt反代目标：acme-v02.api.letsencrypt.org\ngoogle反代目标：dv.acme-v02.api.pki.goog",
  })
  reverseProxy = "";

  @TaskInput({
    title: "跳过本地校验DNS",
    value: false,
    component: {
      name: "a-switch",
      vModel: "checked",
    },
    maybeNeed: true,
    helper: "跳过本地校验可以加快申请速度，同时也会增加失败概率。",
    mergeScript: `return {
      show: ctx.compute(({form})=>{
        return form.sslProvider !== '${AWS_ACM_SSL_PROVIDER}'
      })
    }
    `,
  })
  skipLocalVerify = false;

  @TaskInput({
    title: "检查解析重试次数",
    value: 6,
    component: {
      name: "a-input-number",
      vModel: "value",
    },
    maybeNeed: true,
    helper: `检查域名验证解析记录重试次数，如果你的域名服务商解析生效速度慢，可以适当增加此值\n${AWS_ACM_CHECK_RETRY_HELPER}`,
  })
  maxCheckRetryCount = 6;

  @TaskInput({
    title: "等待解析生效时长",
    value: 30,
    component: {
      name: "a-input-number",
      vModel: "value",
    },
    maybeNeed: true,
    helper: "等待解析生效时长（秒），如果使用CNAME方式校验，本地验证失败，可以尝试延长此时间（比如5-10分钟）",
    mergeScript: `return {
      show: ctx.compute(({form})=>{
        return form.sslProvider !== '${AWS_ACM_SSL_PROVIDER}'
      })
    }
    `,
  })
  waitDnsDiffuseTime = 30;

  @TaskInput({
    title: "证书申请失败重试次数",
    value: 1,
    component: {
      name: "a-input-number",
      vModel: "value",
      min: 0,
      step: 1,
    },
    maybeNeed: true,
    helper: "证书申请失败后，等待30秒再自动重试；0表示不重试",
  })
  certApplyRetryCount?: number;

  acme!: AcmeService;

  eab!: EabAccess;

  // 当前颁发机构在系统「流水线设置」中的配置（内置 + 自定义），onInit 时解析
  protected acmeProvider?: CustomAcmeProvider;

  async onInit() {}

  protected async getAcmeClient() {
    if (this.acme) {
      return this.acme;
    }

    // 解析当前颁发机构的系统配置（内置 + 自定义），自定义未配置时直接报错
    this.acmeProvider = await this.getAcmeProvider();

    let eab: EabAccess = null;
    const isNewVersion = this.version === 2 || this.acmeAccountAccessId !== undefined;
    // 内置非 LE 颁发机构需要走EAB获取流程；自定义ACME无需EAB（其EAB在ACME账号授权中按需选填）
    // 端点地址来自账号的颁发机构（AWS ACM）只能通过 ACME 账号申请，不走临时创建账号的独立EAB流程
    const sslProviderFeature = getSslProviderFeature(this.sslProvider);
    if (!isNewVersion && this.sslProvider && !this.sslProvider.startsWith("letsencrypt") && this.acmeProvider?.builtIn && !sslProviderFeature) {
      if (this.sslProvider === "google" && this.googleAccessId) {
        this.logger.info("当前正在使用 google服务账号授权获取EAB");
        const googleAccess = await this.getAccess(this.googleAccessId);
        const googleClient = new GoogleClient({
          access: googleAccess,
          logger: this.logger,
        });
        eab = await googleClient.getEab();
      } else {
        const getEab = async (type: string) => {
          if (this.eabAccessId) {
            this.logger.info(`当前正在使用 ${type} EAB授权`);
            eab = await this.getAccess(this.eabAccessId);
          } else if (this[`${type}CommonEabAccessId`]) {
            this.logger.info(`当前正在使用 ${type} 公共EAB授权`);
            eab = await this.getAccess(this[`${type}CommonEabAccessId`], true);
          } else {
            throw new Error(`${type}需要配置EAB授权`);
          }
        };
        await getEab(this.sslProvider);
      }
    }
    const customEab = await this.resolveCustomAcmeEab();
    if (customEab !== undefined) {
      eab = customEab;
    }
    this.eab = eab;
    const subDomainsGetter = await this.ctx.serviceGetter.get<ISubDomainsGetter>("subDomainsGetter");
    const domainParser = new DomainParser(subDomainsGetter, this.logger);

    const provider = this.acmeProvider as any;
    const builtInProvider = provider?.builtIn === true;
    this.acme = new AcmeService({
      userId: this.ctx.user.id,
      userContext: this.userContext,
      logger: this.logger,
      sslProvider: this.sslProvider,
      // 自定义ACME：Directory URL 来自系统「流水线设置」中的配置；内置颁发机构走内置端点
      directoryUrl: provider?.builtIn ? undefined : provider?.directoryUrl,
      eab,
      skipLocalVerify: this.skipLocalVerify,
      useMappingProxy: this.useProxy,
      // 颁发机构配置了反向代理地址时优先使用，否则使用任务上填写的反向代理
      reverseProxy: provider?.reverseProxy || this.reverseProxy,
      privateKeyType: this.privateKeyType,
      signal: this.ctx.signal,
      maxCheckRetryCount: this.maxCheckRetryCount,
      domainParser,
      subDomainsGetter: subDomainsGetter,
      waitDnsDiffuseTime: this.waitDnsDiffuseTime,
      dnsServers: await this.resolveDnsServers(),
      extraHeaders: provider?.extraHeaders,
      // 已配置时以 provider 为准；未配置时保留第三方ACME原有兼容行为，内置CA使用严格策略
      strictResourceOrigin: provider?.strictResourceOrigin ?? builtInProvider,
      maxRedirects: provider?.maxRedirects ?? 21,
      allowPrivateNetworks: provider?.allowPrivateNetworks === true,
    });
    return this.acme;
  }

  /**
   * 子类可返回自定义EAB（本地CA插件内联凭证），返回undefined表示沿用内置逻辑。
   */
  protected async resolveDnsServers(): Promise<string[] | undefined> {
    return undefined;
  }

  protected async resolveCustomAcmeEab(): Promise<EabAccess | null | undefined> {
    return undefined;
  }

  /**
   * 自定义ACME通常必须复用已注册账号；子类使用内联EAB时允许临时创建账号。
   */
  protected requiresAcmeAccount(): boolean {
    const isCustomSslProvider = this.acmeProvider != null && this.acmeProvider.builtIn !== true;
    // 端点地址只记录在 ACME 账号上的颁发机构（AWS ACM），旧版步骤也必须选择账号
    const accountOnly = getSslProviderFeature(this.sslProvider)?.directoryUrlFromAccount === true;
    return this.version === 2 || isCustomSslProvider || accountOnly;
  }

  /**
   * 获取当前颁发机构在系统「流水线设置」中的配置（内置 + 自定义）；未找到时给出明确报错
   */
  protected async getAcmeProvider(): Promise<CustomAcmeProvider> {
    if (!this.sslProvider) {
      throw new Error("请先选择证书颁发机构");
    }
    const customAcmeProviderService: any = await this.ctx.serviceGetter.get("customAcmeProviderService");
    const provider = await customAcmeProviderService.getBySslProvider(this.sslProvider);
    if (!provider) {
      throw new Error(`未找到颁发机构【${this.sslProvider}】的配置，请到「系统设置-流水线设置」中检查自定义ACME配置`);
    }
    // 软停用：enabled=false 的颁发机构保留配置但拒绝选用（本地CA同步条目可单独暂停）
    if (provider.enabled === false) {
      throw new Error(`颁发机构【${provider.title || this.sslProvider}】已停用，请到「系统设置-流水线设置」中启用后再申请`);
    }
    return provider;
  }

  /**
   * 证书颁发机构下拉选项（remote-select action）：系统「流水线设置」中的全部颁发机构（内置 + 自定义ACME）
   */
  async onSslProviderList() {
    const customAcmeProviderService: any = await this.ctx.serviceGetter.get("customAcmeProviderService");
    const providers = (await customAcmeProviderService.getAll()) || [];
    return providers
      .filter(provider => provider.sslProvider && provider.title && provider.enabled !== false)
      .map(provider => ({
        value: provider.sslProvider,
        label: provider.builtIn ? provider.title : `${provider.title}（自定义ACME）`,
      }));
  }

  private async resolveReusePrivateKey(): Promise<string | undefined> {
    if (!this.reuseKey) {
      return undefined;
    }
    let oldCert: CertReader | undefined;
    try {
      oldCert = await this.readLastCert();
    } catch (e: any) {
      this.logger.warn(`读取上次证书失败，重新生成私钥：${e?.message || e}`);
      return undefined;
    }
    const oldKey = oldCert?.cert?.key;
    if (!oldKey) {
      this.logger.info("没有找到上次证书私钥，重新生成私钥");
      return undefined;
    }
    if (!isPrivateKeyCompatible(oldKey, this.privateKeyType)) {
      this.logger.warn("上次证书私钥算法与当前配置不一致或无法解析，重新生成私钥");
      return undefined;
    }
    this.logger.info("复用上次证书私钥，保持证书公钥不变");
    return oldKey;
  }

  async doCertApply() {
    await this.getAcmeClient();
    // 自定义ACME暂不支持DNS持久验证
    // if (this.acmeProvider && this.acmeProvider.builtIn !== true && this.challengeType === "dns-persist") {
    //   throw new Error("自定义ACME不支持DNS持久验证，请改用其他域名验证方式");
    // }
    let email = this.email;
    if (this.eab && this.eab.email) {
      email = this.eab.email;
    }
    const domains = this["domains"];

    const csrInfo = merge(
      {
        // country: "CN",
        // state: "GuangDong",
        // locality: "ShengZhen",
        // organization: "CertD Org.",
        // organizationUnit: "IT Department",
        // emailAddress: email,
      },
      this.csrInfo ? JSON.parse(this.csrInfo) : {}
    );
    this.logger.info("开始申请证书,", email, domains);

    let dnsProvider: IDnsProvider = null;
    let domainsVerifyPlan: DomainsVerifyPlan = null;
    let acmeAccount: AcmeAccountInfo = null;
    const sslProviderFeature = getSslProviderFeature(this.sslProvider);
    const preValidated = this.resolvePreValidated(sslProviderFeature);
    if (this.acmeAccountAccessId) {
      const access: any = await this.getAccess(this.acmeAccountAccessId);
      acmeAccount = this.parseAcmeAccount(access.account);
    } else {
      acmeAccount = await this.getCommonAcmeAccount();
    }
    const isCustomSslProvider = this.acmeProvider != null && this.acmeProvider.builtIn !== true;
    if (this.requiresAcmeAccount() && !acmeAccount) {
      if (sslProviderFeature) {
        throw new NonRetryableException(`${sslProviderFeature.title} 申请证书必须选择 ${sslProviderFeature.title} 的 ACME 账号`);
      }
      // 自定义ACME必须复用ACME账号（账号绑定Directory URL），不允许临时建账号
      throw new Error(isCustomSslProvider ? "自定义ACME必须选择对应的ACME账号" : "请选择颁发机构对应的ACME账号");
    }
    if (acmeAccount) {
      // 颁发机构与账号的配对检查放在读取任何 DNS / CNAME / HTTP 授权之前
      checkAccountMatchesSslProvider(this.sslProvider, acmeAccount.caType);
    }
    if (sslProviderFeature) {
      this.checkPrivateKeyTypeAllowed(sslProviderFeature);
    }
    // 预验证不需要也不读取任何 DNS / CNAME / HTTP 授权，任务上残留的配置一并忽略
    if (!preValidated) {
      if (this.challengeType === "dns-persist") {
        if (!acmeAccount) {
          throw new Error("DNS持久验证需要先选择ACME账号");
        }
        domainsVerifyPlan = await this.createDnsPersistDomainsVerifyPlan(domains, acmeAccount);
      } else if (this.challengeType === "cname" || this.challengeType === "http" || this.challengeType === "dnses") {
        domainsVerifyPlan = await this.createDomainsVerifyPlan(domains, this.domainsVerifyPlan, acmeAccount);
      } else if (this.challengeType === "auto") {
        domainsVerifyPlan = await this.createDomainsVerifyPlanByAuto(domains, acmeAccount);
      } else {
        const dnsProviderType = this.dnsProviderType;
        const access = await this.getAccess(this.dnsProviderAccess);
        dnsProvider = await this.createDnsProvider(dnsProviderType, access);
      }
    }

    const reusePrivateKey = await this.resolveReusePrivateKey();
    const cert = await this.orderWithRetry({
      email,
      domains,
      reusePrivateKey,
      dnsProvider,
      domainsVerifyPlan,
      csrInfo,
      privateKeyType: this.privateKeyType,
      profile: this.certProfile,
      preferredChain: this.preferredChain,
      acmeAccount,
      preValidated,
    });

    const certInfo = this.formatCerts(cert);
    return new CertReader(certInfo);
  }

  /**
   * 由服务端决定实际的验证方式，不依赖表单联动：
   * 颁发机构固定预验证时，无论任务保存的验证方式是什么都按预验证处理；预验证搭配其他颁发机构时在下单前失败
   */
  private resolvePreValidated(feature?: SslProviderFeature): boolean {
    if (feature?.preValidated) {
      if (this.challengeType === PRE_VALIDATED_CHALLENGE_TYPE) {
        this.logger.info(`${feature.title} 使用预验证：域名需已在 ${feature.title} 中完成验证`);
      } else {
        this.logger.info(`${feature.title} 固定使用预验证，已忽略任务保存的域名验证方式（${this.challengeType}）及其 DNS / CNAME / HTTP 授权`);
      }
      return true;
    }
    if (this.challengeType === PRE_VALIDATED_CHALLENGE_TYPE) {
      throw new NonRetryableException("预验证仅适用于 AWS ACM，请为当前颁发机构选择其他域名验证方式");
    }
    return false;
  }

  /**
   * 颁发机构限制私钥算法时（AWS ACM），下单前校验；未填写时按 createOrderCsr 的默认算法 rsa_2048 判断
   */
  private checkPrivateKeyTypeAllowed(feature: SslProviderFeature) {
    const privateKeyType = this.privateKeyType || "rsa_2048";
    if (feature.allowedPrivateKeyTypes.includes(privateKeyType)) {
      return;
    }
    const formatType = (type: string) => type.split("_").join(" ").toUpperCase();
    const allowed = feature.allowedPrivateKeyTypes.map(formatType).join("、");
    throw new NonRetryableException(`${feature.title} 仅支持以下私钥算法：${allowed}（当前为 ${formatType(privateKeyType)}），请修改「加密算法」后重新运行`);
  }

  protected async orderWithRetry(orderOptions: Parameters<AcmeService["order"]>[0]) {
    const maxRetryCount = this.getCertApplyRetryCount();
    let retryCount = 0;

    while (true) {
      try {
        return await this.acme.order(orderOptions);
      } catch (e: any) {
        if (e instanceof NonRetryableException) {
          throw e;
        }
        if (e?.name === "CancelError" || retryCount >= maxRetryCount) {
          throw e;
        }

        retryCount++;
        this.logger.warn(`证书申请失败，等待30秒后重试（${retryCount}/${maxRetryCount}）`, e);
        await utils.sleep(CERT_APPLY_RETRY_DELAY_MS);
      }
    }
  }

  private getCertApplyRetryCount() {
    const retryCount = Number(this.certApplyRetryCount || 1);
    if (!Number.isFinite(retryCount) || retryCount <= 0) {
      return 0;
    }
    return Math.floor(retryCount);
  }

  async createDnsProvider(dnsProviderType: string, dnsProviderAccess: any): Promise<IDnsProvider> {
    const domainParser = this.acme.options.domainParser;
    const context: DnsProviderContext = {
      access: dnsProviderAccess,
      logger: this.logger,
      http: this.ctx.http,
      utils,
      domainParser,
      serviceGetter: this.ctx.serviceGetter,
    };
    return await createDnsProvider({
      dnsProviderType,
      context,
    });
  }

  parseAcmeAccount(account: string | AcmeAccountInfo): AcmeAccountInfo {
    if (!account) {
      throw new Error("ACME账号授权缺少账号信息，请重新生成ACME账号");
    }
    const parsed = typeof account === "string" ? JSON.parse(account) : account;
    if (!parsed.accountKey || !parsed.accountUri) {
      throw new Error("ACME账号无效，请重新生成ACME账号");
    }
    if (!parsed.issuer) {
      parsed.issuer = getDnsPersistIssuer(parsed.directoryUrl || parsed.accountUri);
    }
    return parsed;
  }

  async getCommonAcmeAccount(): Promise<AcmeAccountInfo | null> {
    if (!this.sslProvider || this.sslProvider === "letsencrypt" || this.sslProvider === "letsencrypt_staging") {
      return null;
    }
    const commonAccessId = this[`${this.sslProvider}CommonAcmeAccountAccessId`];
    if (!commonAccessId) {
      return null;
    }
    const accessService: any = this.ctx.accessService;
    if (!accessService?.getCommonById) {
      return null;
    }
    const access = await accessService.getCommonById(commonAccessId);
    if (!access?.account) {
      return null;
    }
    this.logger.info(`使用系统公共${this.sslProvider} ACME账号`);
    return this.parseAcmeAccount(access.account);
  }

  private async createDnsPersistDomainsVerifyPlan(domains: string[], acmeAccount: AcmeAccountInfo): Promise<DomainsVerifyPlan> {
    const plan: DomainsVerifyPlan = {};
    const domainParser = this.acme.options.domainParser;
    for (const fullDomain of domains) {
      const domain = fullDomain.replaceAll("*.", "");
      const mainDomain = await domainParser.parse(domain);
      const persistRecord = this.domainsVerifyPlan?.[mainDomain]?.dnsPersistVerifyPlan?.[domain];
      plan[domain] = this.createDnsPersistDomainVerifyPlan(domain, mainDomain, acmeAccount, persistRecord);
    }
    return plan;
  }

  private createDnsPersistDomainVerifyPlan(domain: string, mainDomain: string, acmeAccount: AcmeAccountInfo, persistRecord?: DnsPersistRecordInput): DomainVerifyPlan {
    if (!persistRecord) {
      throw new Error(`DNS持久验证记录${domain}不存在，请先创建并校验`);
    }
    if (persistRecord.status !== "valid") {
      throw new Error(`DNS持久验证记录${domain}还未校验成功`);
    }
    return {
      type: "dns-persist",
      mainDomain,
      domain,
      dnsPersistVerifyPlan: {
        hostRecord: persistRecord.hostRecord || `_validation-persist.${domain}`,
        recordValue: persistRecord.recordValue || this.buildDnsPersistRecordValue(acmeAccount.accountUri, true, undefined, acmeAccount.issuer),
        accountUri: persistRecord.accountUri || acmeAccount.accountUri,
      },
    };
  }

  buildDnsPersistRecordValue(accountUri: string, wildcard = false, persistUntil?: number, issuer = "letsencrypt.org") {
    const parts = [issuer, `accounturi=${accountUri}`];
    if (wildcard !== false) {
      parts.push("policy=wildcard");
    }
    if (persistUntil) {
      parts.push(`persistUntil=${persistUntil}`);
    }
    return parts.join("; ");
  }

  async createDomainsVerifyPlan(domains: string[], verifyPlanSetting: DomainsVerifyPlanInput, acmeAccount?: AcmeAccountInfo): Promise<DomainsVerifyPlan> {
    const plan: DomainsVerifyPlan = {};

    const domainParser = this.acme.options.domainParser;
    for (const fullDomain of domains) {
      const domain = fullDomain.replaceAll("*.", "");
      const mainDomain = await domainParser.parse(domain);
      const planSetting: DomainVerifyPlanInput = verifyPlanSetting[mainDomain];
      if (planSetting == null) {
        throw new Error(`没有找到域名（${domain}）的校验计划（如果您在流水线创建之后设置了子域名托管，需要重新编辑证书申请任务和重新校验cname记录的校验状态）`);
      }
      if (planSetting.type === "dns") {
        plan[domain] = await this.createDnsDomainVerifyPlan(planSetting, domain, mainDomain);
      } else if (planSetting.type === "cname") {
        plan[domain] = await this.createCnameDomainVerifyPlan(domain, mainDomain);
      } else if (planSetting.type === "http") {
        plan[domain] = await this.createHttpDomainVerifyPlan(planSetting.httpVerifyPlan[domain], domain, mainDomain);
      } else if (planSetting.type === "dns-persist") {
        if (!acmeAccount) {
          throw new Error("DNS持久验证需要先选择ACME账号");
        }
        plan[domain] = this.createDnsPersistDomainVerifyPlan(domain, mainDomain, acmeAccount, planSetting.dnsPersistVerifyPlan?.[domain]);
      }
    }
    return plan;
  }

  protected async createDomainsVerifyPlanByAuto(domains: string[], acmeAccount?: AcmeAccountInfo) {
    //从数据库里面自动选择校验方式
    // domain list
    const domainList = new Set<string>();
    //整理域名
    for (let domain of domains) {
      domain = domain.replaceAll("*.", "");
      domainList.add(domain);
    }
    const domainVerifierGetter: IDomainVerifierGetter = await this.ctx.serviceGetter.get("domainVerifierGetter");

    const verifiers: DomainVerifiers = await domainVerifierGetter.getVerifiers([...domainList]);

    const plan: DomainsVerifyPlan = {};

    const missingDomains: string[] = [];
    // 以请求域名列表为准逐项检查，避免 getVerifiers 直接漏掉某些域名
    for (const domain of domainList) {
      const verifier = verifiers[domain];
      if (verifier == null) {
        missingDomains.push(domain);
        continue;
      }
      if (verifier.type === "dns") {
        plan[domain] = await this.createDnsDomainVerifyPlan(verifier.dns, domain, verifier.mainDomain);
      } else if (verifier.type === "cname") {
        plan[domain] = await this.createCnameDomainVerifyPlan(domain, verifier.mainDomain);
      } else if (verifier.type === "http") {
        plan[domain] = await this.createHttpDomainVerifyPlan(verifier.http, domain, verifier.mainDomain);
      }
    }

    if (missingDomains.length > 0) {
      throw new Error(`没有找到与该域名（${missingDomains[0]}）匹配的校验方式，请先到‘域名管理’页面添加校验方式`);
    }
    return plan;
  }


  private async createDnsDomainVerifyPlan(planSetting: DnsVerifier, domain: string, mainDomain: string): Promise<DomainVerifyPlan> {
    const access = await this.getAccess(planSetting.dnsProviderAccessId);
    return {
      type: "dns",
      mainDomain,
      domain,
      dnsProvider: await this.createDnsProvider(planSetting.dnsProviderType, access),
    };
  }

  private async createHttpDomainVerifyPlan(httpSetting: HttpVerifier, domain: string, mainDomain: string): Promise<DomainVerifyPlan> {
    const httpUploaderContext = {
      accessService: this.ctx.accessService,
      logger: this.logger,
      utils,
    };

    const access = await this.getAccess(httpSetting.httpUploaderAccess);
    let rootDir = httpSetting.httpUploadRootDir;
    if (!rootDir.endsWith("/") && !rootDir.endsWith("\\")) {
      rootDir = rootDir + "/";
    }
    this.logger.info("上传方式", httpSetting.httpUploaderType);
    const httpUploader = await ossClientFactory.createOssClientByType(httpSetting.httpUploaderType, {
      access,
      rootDir: rootDir,
      ctx: httpUploaderContext,
    });
    return {
      type: "http",
      domain,
      mainDomain,
      httpVerifyPlan: {
        type: "http",
        domain,
        httpUploader,
      },
    };
  }

  private async createCnameDomainVerifyPlan(domain: string, mainDomain: string): Promise<DomainVerifyPlan> {
    const cnameRecord = await this.ctx.cnameProxyService.getByDomain(domain);
    if (cnameRecord == null) {
      throw new Error(`请先配置${domain}的CNAME记录，并通过校验`);
    }
    if (cnameRecord.status !== "valid") {
      throw new Error(`CNAME记录${domain}的校验状态为${cnameRecord.status}，请等待校验通过`);
    }

    // 主域名异常
    if (cnameRecord.mainDomain && mainDomain && cnameRecord.mainDomain !== mainDomain) {
      throw new Error(`CNAME记录${domain}的域名与配置的主域名不一致（${cnameRecord.mainDomain}≠${mainDomain}），请确认是否在流水线创建之后修改了子域名托管，您需要重新校验CNAME记录的校验状态`);
    }

    let dnsProvider = cnameRecord.commonDnsProvider;
    if (cnameRecord.cnameProvider.id > 0) {
      dnsProvider = await this.createDnsProvider(cnameRecord.cnameProvider.dnsProviderType, cnameRecord.cnameProvider.access);
    }

    return {
      type: "cname",
      domain,
      mainDomain,
      cnameVerifyPlan: {
        domain: cnameRecord.cnameProvider.domain,
        fullRecord: cnameRecord.recordValue,
        dnsProvider,
      },
    };
  }
}

new CertApplyPlugin();
