import * as acme from "@certd/acme-client";
import type { Challenge, ClientAutoOptions, ClientExternalAccountBindingOptions, UrlMapping } from "@certd/acme-client";
import { ILogger, utils } from "@certd/basic";
import { IContext } from "@certd/pipeline";
import { IDnsProvider, IDomainParser, ISubDomainsGetter } from "@certd/plugin-lib";
import punycode from "punycode.js";
import { IOssClient } from "../../../plugin-lib/index.js";
import { NonRetryableException } from "@certd/lib-server";
import { normalizePrivateKeyPem } from "./cert-key-reuse.js";
import { checkAccountMatchesSslProvider, createAccountRequiredError, getSslProviderFeature, getValidDirectoryUrl, SslProviderFeature } from "./ssl-provider-features.js";
/** RFC 8555 §6.7：颁发机构不接受 CSR 时返回的问题类型 */
const ACME_BAD_CSR_ERROR_TYPE = "urn:ietf:params:acme:error:badCSR";

export async function createOrderCsr(req: {
  domains: string[];
  csrInfo?: any;
  privateKeyType?: string;
  reusePrivateKey?: string;
}): Promise<{ key: Buffer; csr: Buffer; reused: boolean }> {
  const altNames = req.domains;
  let privateKey: Buffer | null = null;
  let outputKey: Buffer | null = null;
  if (req.reusePrivateKey) {
    outputKey = Buffer.from(req.reusePrivateKey);
    // WebCrypto只接受PKCS#8；证书输出仍保留原始私钥编码
    privateKey = Buffer.from(normalizePrivateKeyPem(req.reusePrivateKey));
  }
  const privateKeyType = req.privateKeyType || "rsa_2048";
  const privateKeyArr = privateKeyType.split("_");
  const type = privateKeyArr[0];
  let size = 2048;
  if (privateKeyArr.length > 1) {
    size = parseInt(privateKeyArr[1]);
  }
  let encodingType = "pkcs8";
  if (privateKeyArr.length > 2) {
    encodingType = privateKeyArr[2];
  }
  if (privateKey == null) {
    if (type === "ec") {
      privateKey = await acme.crypto.createPrivateEcdsaKey(`P-${size}` as any, encodingType);
    } else {
      privateKey = await acme.crypto.createPrivateRsaKey(size, encodingType);
    }
  }
  let createCsr: any = acme.crypto.createCsr;
  if (!req.reusePrivateKey && encodingType === "pkcs1") {
    // 兼容老版本
    createCsr = acme.forge.createCsr;
  }
  const csrData: any = {
    ...req.csrInfo,
    altNames,
  };
  const [key, csr] = await createCsr(csrData, privateKey);
  return { key: outputKey || Buffer.from(key), csr: Buffer.from(csr), reused: !!req.reusePrivateKey };
}

export type CnameVerifyPlan = {
  type?: string;
  domain: string;
  fullRecord: string;
  dnsProvider: IDnsProvider;
};

export type HttpVerifyPlan = {
  type: string;
  domain: string;
  httpUploader: IOssClient;
};

export type DomainVerifyPlan = {
  domain: string;
  mainDomain: string;
  type: "cname" | "dns" | "http" | "dns-persist";
  dnsProvider?: IDnsProvider;
  cnameVerifyPlan?: CnameVerifyPlan;
  httpVerifyPlan?: HttpVerifyPlan;
  dnsPersistVerifyPlan?: DnsPersistVerifyPlan;
};
export type DomainsVerifyPlan = {
  [key: string]: DomainVerifyPlan;
};

export type AcmeAccountInfo = {
  accountKey: string;
  accountUri: string;
  caType: SSLProvider | string;
  email: string;
  directoryUrl: string;
  issuer?: string;
  eab?: {
    kid?: string;
    hmacKey?: string;
    usedAt?: number;
  };
};

export type DnsPersistVerifyPlan = {
  hostRecord: string;
  recordValue: string;
  accountUri: string;
};

export type Providers = {
  dnsProvider?: IDnsProvider;
  domainsVerifyPlan?: DomainsVerifyPlan;
};

export type CertInfo = {
  crt: string; //fullchain证书
  key: string; //私钥
  csr?: string; //csr
  oc?: string; //仅证书，非fullchain证书
  ic?: string; //中间证书
  pfx?: string;
  der?: string;
  jks?: string;
  one?: string;
  p7b?: string;
};
export type SSLProvider = "letsencrypt" | "google" | "zerossl" | "sslcom" | "letsencrypt_staging" | "awsacm" | "custom";
export type PrivateKeyType = "rsa_1024" | "rsa_2048" | "rsa_3072" | "rsa_4096" | "ec_256" | "ec_384" | "ec_521";
type AcmeEabOptions = ClientExternalAccountBindingOptions & {
  id?: number;
  accountKey?: string;
};
type AcmeServiceOptions = {
  userContext: IContext;
  logger: ILogger;
  sslProvider: SSLProvider;
  eab?: AcmeEabOptions;
  skipLocalVerify?: boolean;
  useMappingProxy?: boolean;
  reverseProxy?: string;
  privateKeyType?: PrivateKeyType;
  signal?: AbortSignal;
  maxCheckRetryCount?: number;
  userId: number;
  domainParser: IDomainParser;
  subDomainsGetter?: ISubDomainsGetter;
  waitDnsDiffuseTime?: number;
  dnsServers?: string[];
  /**
   * 自定义ACME Directory URL（sslProvider=custom 时必填，其他颁发机构缺省使用内置端点）
   */
  directoryUrl?: string;
  /** 附加到每个ACME请求的自定义头（如本地CA仅本地模式的内部凭证） */
  extraHeaders?: Record<string, string>;
  /** 第三方ACME兼容开关：目录资源是否必须与目录同源，默认true */
  strictResourceOrigin?: boolean;
  /** 第三方ACME兼容开关：最大重定向次数，默认跟随公共客户端策略 */
  maxRedirects?: number;
  /** 仅受控内网CA开启：允许挑战访问私网/回环地址 */
  allowPrivateNetworks?: boolean;
};

export class AcmeService {
  options: AcmeServiceOptions;
  userContext: IContext;
  logger: ILogger;
  sslProvider: SSLProvider;
  skipLocalVerify = true;
  eab?: AcmeEabOptions;
  constructor(options: AcmeServiceOptions) {
    this.options = options;
    this.userContext = options.userContext;
    this.logger = options.logger;
    this.sslProvider = options.sslProvider || "letsencrypt";
    this.eab = options.eab;
    this.skipLocalVerify = options.skipLocalVerify ?? false;
    // acme.setLogger((message: any, ...args: any[]) => {
    //   this.logger.info(message, ...args);
    // });
  }

  async getAccountConfig(email: string, urlMapping: UrlMapping): Promise<any> {
    let conf = (await this.userContext.getObj(this.buildAccountKey(email))) || {};
    const eabAccountKey = this.getEabAccountPrivateKey();
    if (eabAccountKey) {
      conf = {
        ...((await this.userContext.getObj(this.buildAccessAccountKey())) || {}),
        key: eabAccountKey,
      };
    }
    if (urlMapping && urlMapping.mappings) {
      for (const key in urlMapping.mappings) {
        if (Object.prototype.hasOwnProperty.call(urlMapping.mappings, key)) {
          const element = urlMapping.mappings[key];
          if (conf.accountUrl?.indexOf(element) > -1) {
            //如果用了代理url，要替换回去
            conf.accountUrl = conf.accountUrl.replace(element, key);
          }
        }
      }
    }
    return conf;
  }

  buildAccountKey(email: string) {
    return `acme.config.${this.sslProvider}.${email}`;
  }

  buildAccessAccountKey() {
    return `acme.config.${this.sslProvider}.access.${this.eab.id}`;
  }

  getEabAccountPrivateKey() {
    if (!this.eab?.accountKey) {
      return null;
    }
    let accountKey;
    try {
      accountKey = JSON.parse(this.eab.accountKey);
    } catch {
      return this.eab.accountKey;
    }
    if (accountKey.kid !== this.eab.kid) {
      throw new Error("EAB的KID已变化，请点击刷新重新生成ACME账号私钥");
    }
    return accountKey.privateKey;
  }

  formatCreateAccountError(e: any) {
    const message = e?.message || "";
    if (message.includes("Unknown external account binding (EAB) key")) {
      return new Error(`EAB授权已失效或已过期，请重新获取EAB授权并刷新ACME账号私钥后重试。原始错误：${message}`);
    }
    return e;
  }

  async saveAccountConfig(email: string, conf: any) {
    if (this.getEabAccountPrivateKey()) {
      // userContext 跟用户走。公共 EAB 场景下这里仅作为当前用户缓存；
      // 其他用户会通过 onlyReturnExisting 用同一个账号私钥取回 accountUrl。
      await this.userContext.setObj(this.buildAccessAccountKey(), { accountUrl: conf.accountUrl });
      return;
    }
    await this.userContext.setObj(this.buildAccountKey(email), conf);
  }

  buildUrlMapping(directoryUrl: string): UrlMapping {
    let targetUrl = directoryUrl.replace("https://", "");
    targetUrl = targetUrl.substring(0, targetUrl.indexOf("/"));

    const mappings = {
      "acme-v02.api.letsencrypt.org": "le.px.certd.handfree.work",
      "dv.acme-v02.api.pki.goog": "gg.px.certd.handfree.work",
    };
    if (this.options.reverseProxy && targetUrl) {
      mappings[targetUrl] = this.options.reverseProxy;
    }
    return {
      enabled: false,
      mappings,
    };
  }

  async resolveUrlMapping(directoryUrl: string) {
    const urlMapping = this.buildUrlMapping(directoryUrl);
    // 显式配置了反向代理地址（如自定义ACME配置的 reverseProxy）时，直接启用 urlMapping，保证反代始终生效
    if (this.options.reverseProxy) {
      urlMapping.enabled = true;
      return urlMapping;
    }
    if (this.options.useMappingProxy) {
      urlMapping.enabled = true;
      return urlMapping;
    }
    const isOk = await this.testDirectory(directoryUrl);
    if (!isOk) {
      this.logger.info("测试访问失败，自动使用代理");
      urlMapping.enabled = true;
    }
    return urlMapping;
  }

  async getAcmeClient(email: string): Promise<acme.Client> {
    const directoryUrl = this.getDirectoryUrl();
    const urlMapping = await this.resolveUrlMapping(directoryUrl);
    const conf = await this.getAccountConfig(email, urlMapping);
    if (conf.key == null) {
      conf.key = await this.createNewKey();
      await this.saveAccountConfig(email, conf);
      this.logger.info(`创建新的Accountkey:${email}`);
    }

    const client = new acme.Client({
      sslProvider: this.sslProvider,
      directoryUrl: directoryUrl,
      accountKey: conf.key,
      accountUrl: conf.accountUrl,
      externalAccountBinding: this.eab,
      backoffAttempts: this.getBackoffAttempts(),
      backoffMin: 5000,
      backoffMax: 30 * 1000,
      urlMapping,
      signal: this.options.signal,
      logger: this.logger,
      extraHeaders: this.options.extraHeaders,
      strictResourceOrigin: this.options.strictResourceOrigin,
      maxRedirects: this.options.maxRedirects,
      allowPrivateNetworks: this.options.allowPrivateNetworks,
    });

    if (conf.accountUrl == null) {
      const accountPayload = {
        termsOfServiceAgreed: true,
        contact: [`mailto:${email}`],
        externalAccountBinding: this.eab,
      };
      if (this.getEabAccountPrivateKey()) {
        try {
          // RFC 8555 的 newAccount 支持 onlyReturnExisting。
          // 使用同一个账号私钥时，CA 会返回已存在账号的 URL，不会再次消费 EAB。
          await client.createAccount({ onlyReturnExisting: true });
          conf.accountUrl = client.getAccountUrl();
          await this.saveAccountConfig(email, conf);
          return client;
        } catch (e: any) {
          this.logger.info(`未找到已存在的ACME账号，准备创建新账号:${e.message}`);
        }
      }
      try {
        await client.createAccount(accountPayload);
      } catch (e: any) {
        throw this.formatCreateAccountError(e);
      }
      conf.accountUrl = client.getAccountUrl();
      await this.saveAccountConfig(email, conf);
    }
    return client;
  }

  /**
   * 状态查询的退避次数：颁发机构特性要求最少次数时（AWS ACM 签发需要约 2 分钟），取配置值与最少次数中的较大者
   */
  private getBackoffAttempts(): number {
    const configured = this.options.maxCheckRetryCount || 6;
    const feature = getSslProviderFeature(this.sslProvider);
    if (!feature) {
      return configured;
    }
    return Math.max(configured, feature.minOrderPollAttempts);
  }

  async getAcmeClientByAccount(account: AcmeAccountInfo): Promise<acme.Client> {
    if (!account?.accountKey || !account?.accountUri) {
      throw new Error("ACME账号信息无效，请重新生成ACME账号");
    }
    // 配对检查与端点地址校验都必须先于 resolveUrlMapping：后者会探测目录地址
    checkAccountMatchesSslProvider(this.sslProvider, account.caType);
    const directoryUrl = this.resolveAccountDirectoryUrl(account);
    const urlMapping = await this.resolveUrlMapping(directoryUrl);
    return new acme.Client({
      sslProvider: account.caType,
      directoryUrl,
      accountKey: account.accountKey,
      accountUrl: account.accountUri,
      backoffAttempts: this.getBackoffAttempts(),
      backoffMin: 5000,
      backoffMax: 30 * 1000,
      urlMapping,
      signal: this.options.signal,
      logger: this.logger,
      extraHeaders: this.options.extraHeaders,
      strictResourceOrigin: this.options.strictResourceOrigin,
      maxRedirects: this.options.maxRedirects,
      allowPrivateNetworks: this.options.allowPrivateNetworks,
    });
  }

  /**
   * 账号记录的 Directory URL：端点地址来自账号的颁发机构（AWS ACM）必须符合端点格式，使用去空白后的地址；
   * 账号 JSON 是可编辑文本，只在生成时校验不够，每次下单与吊销都要校验
   */
  private resolveAccountDirectoryUrl(account: AcmeAccountInfo): string {
    const feature = getSslProviderFeature(account.caType);
    if (feature?.directoryUrlFromAccount) {
      const directoryUrl = getValidDirectoryUrl(feature, account.directoryUrl);
      if (!directoryUrl) {
        throw new NonRetryableException(`ACME账号的端点地址无效：不是 ${feature.title} ACME 端点格式（应为 ${feature.directoryUrlFormat}），请重新生成 ${feature.title} 的 ACME 账号`);
      }
      return directoryUrl;
    }
    if (account.directoryUrl) {
      return account.directoryUrl;
    }
    return acme.getDirectoryUrl({ sslProvider: account.caType, pkType: this.options.privateKeyType });
  }

  /**
   * 获取ACME Directory URL：
   * 优先使用自定义 directoryUrl（自定义ACME）；缺省时使用内置颁发机构端点
   */
  getDirectoryUrl() {
    if (this.options.directoryUrl) {
      return this.options.directoryUrl;
    }
    const feature = getSslProviderFeature(this.sslProvider);
    if (feature?.directoryUrlFromAccount) {
      // 端点地址只记录在 ACME 账号上，没有内置端点
      throw createAccountRequiredError(feature);
    }
    if (this.sslProvider === "custom") {
      throw new Error("自定义ACME需要填写Directory URL");
    }
    return acme.getDirectoryUrl({ sslProvider: this.sslProvider, pkType: this.options.privateKeyType });
  }

  async createNewKey() {
    const key = await acme.crypto.createPrivateKey(2048);
    return key.toString();
  }

  async challengeCreateFn(authz: any, keyAuthorizationGetter: (challenge: Challenge) => Promise<string>, providers: Providers) {
    this.logger.info("Triggered challengeCreateFn()");

    const fullDomain = authz.identifier.value;
    let domain = await this.options.domainParser.parse(fullDomain);
    this.logger.info("主域名为：" + domain);

    const getChallenge = (type: string) => {
      return authz.challenges.find((c: any) => c.type === type);
    };

    const doHttpVerify = async (challenge: any, httpUploader: IOssClient) => {
      const keyAuthorization = await keyAuthorizationGetter(challenge);
      this.logger.info("http校验");
      const filePath = `.well-known/acme-challenge/${challenge.token}`;
      const fileContents = keyAuthorization;
      this.logger.info(`校验 ${fullDomain} ，准备上传文件：${filePath}`);
      await httpUploader.upload(filePath, Buffer.from(fileContents));
      this.logger.info(`上传文件【${filePath}】成功`);
      return {
        challenge,
        keyAuthorization,
        httpUploader,
      };
    };

    const doDnsVerify = async (challenge: any, fullRecord: string, dnsProvider: IDnsProvider) => {
      this.logger.info("dns校验");
      const keyAuthorization = await keyAuthorizationGetter(challenge);

      let mainDomain = dnsProvider.usePunyCode() ? domain : punycode.toUnicode(domain);
      fullRecord = dnsProvider.usePunyCode() ? fullRecord : punycode.toUnicode(fullRecord);
      const recordValue = keyAuthorization;
      let hostRecord = fullRecord.replace(`${mainDomain}`, "");
      if (hostRecord.endsWith(".")) {
        hostRecord = hostRecord.substring(0, hostRecord.length - 1);
      }

      const mappingDomain = await this.options.subDomainsGetter?.getMappingDomain(mainDomain);
      if (mappingDomain) {
        this.logger.info(`使用映射域名 ${mappingDomain} 创建txt进行校验`);
        mainDomain = dnsProvider.usePunyCode() ? mappingDomain : punycode.toUnicode(mappingDomain);
        fullRecord = `_acme-challenge.${mainDomain}`;
        hostRecord = "_acme-challenge";
      }
      const recordReq = {
        domain: mainDomain,
        fullRecord,
        hostRecord,
        type: "TXT",
        value: recordValue,
      };
      this.logger.info("添加 TXT 解析记录", JSON.stringify(recordReq));
      try {
        const recordRes = await dnsProvider.createRecord(recordReq);
        this.logger.info("添加 TXT 解析记录成功", JSON.stringify(recordRes));
        return {
          recordReq,
          recordRes,
          dnsProvider,
          challenge,
          keyAuthorization,
        };
      } catch (e: any) {
        //@ts-ignore
        e.message = `[${dnsProvider?.constructor?.name}错误] ${e.message}`;
        throw e;
      }
    };

    const doDnsPersistVerify = async (challenge: any, plan: DnsPersistVerifyPlan) => {
      if (challenge == null) {
        throw new Error("该域名不支持dns-persist-01方式校验，请确认当前CA是否已开放该能力");
      }
      this.logger.info("DNS持久验证");
      challenge.expectedRecordValue = plan.recordValue;
      return {
        challenge,
        keyAuthorization: "",
      };
    };

    let dnsProvider = providers.dnsProvider;
    let fullRecord = `_acme-challenge.${fullDomain}`;

    // const origDomain = punycode.toUnicode(domain);
    const origFullDomain = punycode.toUnicode(fullDomain);

    const isIp = utils.domain.isIp(origFullDomain);
    function checkIpChallenge(type: string) {
      if (isIp) {
        throw new Error(`IP证书不支持${type}校验方式，请选择HTTP方式校验`);
      }
    }
    if (providers.domainsVerifyPlan) {
      //按照计划执行
      const domainVerifyPlan = providers.domainsVerifyPlan[origFullDomain] || providers.domainsVerifyPlan[fullDomain];
      if (domainVerifyPlan) {
        if (domainVerifyPlan.type === "dns") {
          checkIpChallenge("dns");
          dnsProvider = domainVerifyPlan.dnsProvider;
        } else if (domainVerifyPlan.type === "cname") {
          checkIpChallenge("cname");
          const cname: CnameVerifyPlan = domainVerifyPlan.cnameVerifyPlan;
          if (cname) {
            dnsProvider = cname.dnsProvider;
            fullRecord = cname.fullRecord;
            domain = await this.options.domainParser.parse(fullRecord);
          } else {
            this.logger.error(`未找到域名${fullDomain}的CNAME校验计划，请修改证书申请配置`);
          }
          if (dnsProvider == null) {
            throw new Error(`未找到域名${fullDomain}CNAME校验计划的DnsProvider，请修改证书申请配置`);
          }
        } else if (domainVerifyPlan.type === "http") {
          const plan: HttpVerifyPlan = domainVerifyPlan.httpVerifyPlan;
          if (plan) {
            const httpChallenge = getChallenge("http-01");
            if (httpChallenge == null) {
              throw new Error("该域名不支持http-01方式校验");
            }
            return await doHttpVerify(httpChallenge, plan.httpUploader);
          } else {
            throw new Error("未找到域名【" + fullDomain + "】的http校验配置");
          }
        } else if (domainVerifyPlan.type === "dns-persist") {
          checkIpChallenge("dns-persist");
          return await doDnsPersistVerify(getChallenge("dns-persist-01"), domainVerifyPlan.dnsPersistVerifyPlan);
        } else {
          throw new Error("不支持的校验类型", domainVerifyPlan.type);
        }
      } else {
        this.logger.warn(`未找到域名${fullDomain}的校验计划，使用默认的dnsProvider`);
      }
    }
    if (!dnsProvider) {
      throw new Error(`域名${fullDomain}没有匹配到任何校验方式，证书申请失败`);
    }

    const dnsChallenge = getChallenge("dns-01");
    checkIpChallenge("dns");
    return await doDnsVerify(dnsChallenge, fullRecord, dnsProvider);
  }

  /**
   * Function used to remove an ACME challenge response
   *
   * @param {object} authz Authorization object
   * @param {object} challenge Selected challenge
   * @param {string} keyAuthorization Authorization key
   * @param recordReq
   * @param recordRes
   * @param dnsProvider dnsProvider
   * @param httpUploader
   * @returns {Promise}
   */

  async challengeRemoveFn(authz: any, challenge: any, keyAuthorization: string, recordReq: any, recordRes: any, dnsProvider?: IDnsProvider, httpUploader?: IOssClient) {
    this.logger.info("执行清理");

    /* http-01 */
    const fullDomain = authz.identifier.value;
    if (challenge.type === "http-01") {
      const filePath = `.well-known/acme-challenge/${challenge.token}`;
      this.logger.info(`Removing challenge response for ${fullDomain} at file: ${filePath}`);
      await httpUploader.remove(filePath);
      this.logger.info(`删除文件【${filePath}】成功`);
    } else if (challenge.type === "dns-01") {
      const mainDomain = await this.options.domainParser.parse(fullDomain);
      const mappingDomain = await this.options.subDomainsGetter?.getMappingDomain(mainDomain);
      let removeRecordReq = recordReq;
      if (mappingDomain) {
        const mappedDomain = dnsProvider.usePunyCode() ? mappingDomain : punycode.toUnicode(mappingDomain);
        removeRecordReq = {
          ...recordReq,
          domain: mappedDomain,
          fullRecord: `_acme-challenge.${mappedDomain}`,
          hostRecord: "_acme-challenge",
        };
      }
      this.logger.info(`删除 TXT 解析记录:${JSON.stringify(removeRecordReq)} ,recordRes = ${JSON.stringify(recordRes)}`);
      try {
        await dnsProvider.removeRecord({
          recordReq: removeRecordReq,
          recordRes,
        });
        this.logger.info("删除解析记录成功");
      } catch (e) {
        this.logger.error("删除解析记录出错：", e);
        throw e;
      }
    } else if (challenge.type === "dns-persist-01") {
      this.logger.info(`DNS持久验证无需清理:${fullDomain}`);
    }
  }

  async order(options: {
    email: string;
    domains: string | string[];
    dnsProvider?: any;
    domainsVerifyPlan?: DomainsVerifyPlan;
    httpUploader?: any;
    csrInfo: any;
    privateKeyType?: string;
    profile?: string;
    preferredChain?: string;
    acmeAccount?: AcmeAccountInfo;
    reusePrivateKey?: string;
    /** 预验证：域名已在颁发机构侧完成验证，不创建任何挑战，也不需要 DNS 授权与域名验证配置 */
    preValidated?: boolean;
  }): Promise<CertInfo> {
    const { email, csrInfo, dnsProvider, domainsVerifyPlan, profile, preferredChain, acmeAccount, preValidated } = options;
    const sslProviderFeature = getSslProviderFeature(this.sslProvider);
    if (preValidated && !sslProviderFeature?.preValidated) {
      throw new NonRetryableException("预验证仅适用于 AWS ACM");
    }
    const client: acme.Client = acmeAccount ? await this.getAcmeClientByAccount(acmeAccount) : await this.getAcmeClient(email);

    let domains = options.domains;
    const encodingDomains = [];
    for (const domain of domains) {
      encodingDomains.push(punycode.toASCII(domain));
    }
    domains = encodingDomains;

    /* Create CSR */
    const { key, csr, reused } = await createOrderCsr({
      domains,
      csrInfo,
      privateKeyType: options.privateKeyType,
      reusePrivateKey: options.reusePrivateKey,
    });
    if (reused) {
      this.logger.info("复用上次证书私钥，保持证书公钥不变");
    }

    if (!preValidated && dnsProvider == null && domainsVerifyPlan == null) {
      throw new Error("dnsProvider 、 domainsVerifyPlan不能都为空");
    }

    const providers: Providers = {
      dnsProvider,
      domainsVerifyPlan,
    };
    /* 自动申请证书 */
    try {
      const autoOptions: ClientAutoOptions = {
        csr,
        email: email,
        termsOfServiceAgreed: true,
        skipChallengeVerification: this.skipLocalVerify,
        challengeCreateFn: async (
          authz: acme.Authorization,
          keyAuthorizationGetter: (challenge: Challenge) => Promise<string>
        ): Promise<{ recordReq?: any; recordRes?: any; dnsProvider?: any; challenge: Challenge; keyAuthorization: string }> => {
          return await this.challengeCreateFn(authz, keyAuthorizationGetter, providers);
        },
        challengeRemoveFn: async (authz: acme.Authorization, challenge: Challenge, keyAuthorization: string, recordReq: any, recordRes: any, dnsProvider: IDnsProvider, httpUploader: IOssClient): Promise<any> => {
          return await this.challengeRemoveFn(authz, challenge, keyAuthorization, recordReq, recordRes, dnsProvider, httpUploader);
        },
        signal: this.options.signal,
        profile,
        preferredChain,
        waitDnsDiffuseTime: this.options.waitDnsDiffuseTime,
        dnsServers: this.options.dnsServers,
      };
      if (preValidated) {
        // 有任何授权不是 valid 就立即失败，不创建挑战；提交签发被限流时在同一订单上有限重试
        autoOptions.requireValidAuthorizations = true;
        autoOptions.finalizeRateLimitRetry = sslProviderFeature.finalizeRateLimitRetry;
      }
      const crt = await client.auto(autoOptions);

      const crtString = crt.toString();
      const cert: CertInfo = {
        crt: crtString,
        key: key.toString(),
        csr: csr.toString(),
      };
      /* Done */
      this.logger.debug(`CSR:\n${cert.csr}`);
      this.logger.debug(`Certificate:\n${cert.crt}`);
      this.logger.info("证书申请成功");
      return cert;
    } catch (e) {
      if (preValidated) {
        throw this.wrapPreValidatedError(e, sslProviderFeature, [options.domains].flat());
      }
      const message = e?.message;
      const REDUNDANT_WILDCARD_DOMAIN_ERROR = "redundant with a wildcard domain in the same request";
      if (message != null && message.indexOf(REDUNDANT_WILDCARD_DOMAIN_ERROR) >= 0) {
        throw new NonRetryableException(`通配符域名已经包含了普通域名，请删除其中一个（${message}）`);
      }
      throw e;
    }
  }

  /**
   * 预验证下单失败时包装为不可重试的错误：开头列出涉及的域名，保留颁发机构返回的原始信息，末尾追加固定引导。
   * 授权检查失败时列出错误自带的未通过域名，其他失败列出本次申请的全部域名；用户取消原样抛出
   */
  private wrapPreValidatedError(e: any, feature: SslProviderFeature, requestedDomains: string[]) {
    if (e?.name === "CancelError") {
      return e;
    }
    let domains = requestedDomains;
    if (e?.name === "AuthorizationNotValidError" && Array.isArray(e.domains)) {
      domains = e.domains;
    }
    let reason = e?.message || String(e);
    let status: number | undefined;
    let problemType: string | undefined;
    if (e?.name === "AcmeApiError") {
      status = e.status;
      problemType = e.type;
    } else if (e?.name === "FinalizeRateLimitedError") {
      // 限流重试用尽：消息已含 HTTP 429 与颁发机构的说明，只补问题类型
      problemType = e.type;
    } else if (typeof e?.status === "number" && e?.response?.data) {
      // HTTP 层直接拒绝的响应（如 429）以 HttpError 抛出，消息只有状态码与地址，颁发机构的说明在响应正文里
      const problem = e.response.data.error || e.response.data;
      status = e.status;
      problemType = problem.type;
      if (problem.detail) {
        reason = problem.detail;
      }
    } else if (e?.type) {
      // 订单变为 invalid 时（HTTP 200）问题类型取自订单的 error 字段，没有可附的状态码
      problemType = e.type;
    }
    const parts: string[] = [];
    if (status) {
      parts.push(`HTTP ${status}`);
    }
    // 颁发机构没给说明时原因本身就是问题类型，不再重复
    if (problemType && !reason.includes(problemType)) {
      parts.push(problemType);
    }
    if (parts.length > 0) {
      // 带上颁发机构的 HTTP 状态码与 ACME 问题类型，便于对照文档排查
      reason = `${reason}（${parts.join("，")}）`;
    }
    let guidance = feature.failureGuidance;
    if (problemType === ACME_BAD_CSR_ERROR_TYPE) {
      guidance = feature.csrRejectedGuidance;
    }
    const lines = [`${feature.title} 证书申请失败，涉及域名：${domains.join(", ")}`, `原因：${reason}`, "", guidance];
    return new NonRetryableException(lines.join("\n"));
  }

  /**
   * 吊销证书
   *
   * 优先使用ACME账号私钥签名吊销请求（RFC 8555 §7.6 方式一）；
   * 未提供ACME账号时，使用证书私钥签名吊销请求（RFC 8555 §7.6 方式二），此时无需账号信息。
   */
  async revokeCert(req: { cert: CertInfo; acmeAccount?: AcmeAccountInfo }) {
    const { cert, acmeAccount } = req;
    if (!cert?.crt) {
      throw new Error("证书内容为空，无法吊销");
    }
    if (acmeAccount) {
      // 方式一：使用ACME账号私钥签名
      const client = await this.getAcmeClientByAccount(acmeAccount);
      await client.revokeCertificate(cert.crt);
      this.logger.info("证书吊销成功（ACME账号方式）");
      return;
    }
    const feature = getSslProviderFeature(this.sslProvider);
    if (feature?.directoryUrlFromAccount) {
      // 端点地址只记录在 ACME 账号上，不支持证书私钥方式吊销；判断放在「证书私钥为空」之前，给出准确原因
      throw createAccountRequiredError(feature);
    }
    // 方式二：使用证书私钥签名
    if (!cert.key) {
      throw new Error("证书私钥为空，无法使用证书私钥方式吊销，请先在该流水线中配置ACME账号");
    }
    const directoryUrl = this.getDirectoryUrl();
    const urlMapping = await this.resolveUrlMapping(directoryUrl);
    const client = new acme.Client({
      sslProvider: this.sslProvider,
      directoryUrl,
      accountKey: cert.key,
      urlMapping,
      logger: this.logger,
      extraHeaders: this.options.extraHeaders,
      strictResourceOrigin: this.options.strictResourceOrigin,
      maxRedirects: this.options.maxRedirects,
      allowPrivateNetworks: this.options.allowPrivateNetworks,
    });
    // 使用证书私钥签名吊销请求（JWS header 携带证书公钥 jwk，而非账号 kid）
    await client.revokeCertificate(cert.crt, {}, { includeJwsKid: false });
    this.logger.info("证书吊销成功（证书私钥方式）");
  }

  buildCommonNameByDomains(domains: string | string[]): {
    commonName?: string;
    altNames: string[] | undefined;
  } {
    if (typeof domains === "string") {
      domains = domains.split(",");
    }
    if (domains.length === 0) {
      throw new Error("domain can not be empty");
    }

    return {
      // commonName,
      altNames: domains,
    };
  }

  private async testDirectory(directoryUrl: string) {
    try {
      await utils.http.request({
        url: directoryUrl,
        method: "GET",
        timeout: 10000,
      });
    } catch (e) {
      this.logger.error(`${directoryUrl}，测试访问失败`, e.message);
      return false;
    }
    this.logger.info(`${directoryUrl}，测试访问成功`);
    return true;
  }
}
