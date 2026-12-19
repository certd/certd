import assert from "assert";
import esmock from "esmock";
import { HttpError, utils } from "@certd/basic";
import { NonRetryableException } from "@certd/lib-server";
import { AcmeApiError, AuthorizationNotValidError, CancelError, Client, crypto as acmeCrypto, FinalizeRateLimitedError } from "@certd/acme-client";
import { AcmeService } from "./acme.js";
import { AWS_ACM_LINKS } from "./ssl-provider-features.js";

const logger = {
  info() {},
  error() {},
  warn() {},
  debug() {},
};

describe("AcmeService account config", () => {
  it("keeps legacy email-based account config when EAB has no saved account key", async () => {
    const userContext = {
      async getObj(key: string) {
        if (key === "acme.config.google.user@example.com") {
          return {
            key: "legacy-email-key",
            accountUrl: "https://dv.acme-v02.api.pki.goog/acme/acct/legacy",
          };
        }
        return null;
      },
      async setObj() {},
    };
    const service = new AcmeService({
      userId: 1,
      userContext: userContext as any,
      logger: logger as any,
      sslProvider: "google",
      eab: {
        id: 12,
        kid: "kid-1",
        hmacKey: "hmac",
      } as any,
      domainParser: {} as any,
    });

    const conf = await service.getAccountConfig("user@example.com", { enabled: false, mappings: {} });

    assert.equal(conf.key, "legacy-email-key");
    assert.equal(conf.accountUrl, "https://dv.acme-v02.api.pki.goog/acme/acct/legacy");
  });

  it("uses the account key saved on the EAB access before legacy email config", async () => {
    const userContext = {
      async getObj(key: string) {
        if (key === "acme.config.google.access.12") {
          return { accountUrl: "https://dv.acme-v02.api.pki.goog/acme/acct/1" };
        }
        if (key === "acme.config.google.user@example.com") {
          return { key: "legacy-email-key" };
        }
        return null;
      },
      async setObj() {},
    };
    const service = new AcmeService({
      userId: 1,
      userContext: userContext as any,
      logger: logger as any,
      sslProvider: "google",
      eab: {
        id: 12,
        kid: "kid-1",
        hmacKey: "hmac",
        accountKey: JSON.stringify({ kid: "kid-1", privateKey: "eab-account-key" }),
      } as any,
      domainParser: {} as any,
    });

    const conf = await service.getAccountConfig("user@example.com", { enabled: false, mappings: {} });

    assert.equal(conf.key, "eab-account-key");
    assert.equal(conf.accountUrl, "https://dv.acme-v02.api.pki.goog/acme/acct/1");
  });

  it("rejects an EAB account key generated for another kid", async () => {
    const service = new AcmeService({
      userId: 1,
      userContext: {} as any,
      logger: logger as any,
      sslProvider: "google",
      eab: {
        id: 12,
        kid: "kid-2",
        hmacKey: "hmac",
        accountKey: JSON.stringify({ kid: "kid-1", privateKey: "eab-account-key" }),
      } as any,
      domainParser: {} as any,
    });

    assert.throws(() => service.getEabAccountPrivateKey(), /请点击刷新重新生成ACME账号私钥/);
  });

  it("formats expired EAB errors with a Chinese recovery hint", () => {
    const service = new AcmeService({
      userId: 1,
      userContext: {} as any,
      logger: logger as any,
      sslProvider: "google",
      eab: {
        id: 12,
        kid: "kid-1",
        hmacKey: "hmac",
      } as any,
      domainParser: {} as any,
    });

    const error = service.formatCreateAccountError(new Error("Unknown external account binding (EAB) key. This may be due to the EAB key expiring"));

    assert.match(error.message, /EAB授权已失效或已过期/);
    assert.match(error.message, /请重新获取EAB授权并刷新ACME账号私钥后重试/);
  });
});

describe("AcmeService challenge", () => {
  it("removes DNS TXT record using the mapped domain", async () => {
    let removeOptions: any;
    const recordRes = { id: "record-id" };
    const service = new AcmeService({
      userId: 1,
      userContext: {} as any,
      logger: logger as any,
      sslProvider: "letsencrypt",
      domainParser: {
        async parse() {
          return "example.com";
        },
      } as any,
      subDomainsGetter: {
        async getSubDomains() {
          return [];
        },
        async hasSubDomain() {
          return null;
        },
        async getMappingDomain(domain: string) {
          assert.equal(domain, "example.com");
          return "mapped.example.net";
        },
      },
    });
    const dnsProvider = {
      usePunyCode() {
        return false;
      },
      async removeRecord(options: any) {
        removeOptions = options;
      },
    } as any;

    await service.challengeRemoveFn(
      { identifier: { value: "www.example.com" } },
      { type: "dns-01" },
      "key-auth",
      {
        domain: "example.com",
        fullRecord: "_acme-challenge.example.com",
        hostRecord: "_acme-challenge",
        type: "TXT",
        value: "key-auth",
      },
      recordRes,
      dnsProvider
    );

    assert.deepEqual(removeOptions.recordReq, {
      domain: "mapped.example.net",
      fullRecord: "_acme-challenge.mapped.example.net",
      hostRecord: "_acme-challenge",
      type: "TXT",
      value: "key-auth",
    });
    assert.equal(removeOptions.recordRes, recordRes);
  });

  it("parses cname TXT full record to choose the delegated DNS zone", async () => {
    const parseCalls: string[] = [];
    const service = new AcmeService({
      userId: 1,
      userContext: {} as any,
      logger: logger as any,
      sslProvider: "letsencrypt",
      domainParser: {
        async parse(fullDomain: string) {
          parseCalls.push(fullDomain);
          if (fullDomain === "certd-key.cname.sub.example.com") {
            return "sub.example.com";
          }
          return "example.com";
        },
      } as any,
    });
    const dnsProvider = {
      usePunyCode() {
        return false;
      },
      async createRecord(recordReq: any) {
        assert.equal(recordReq.domain, "sub.example.com");
        assert.equal(recordReq.fullRecord, "certd-key.cname.sub.example.com");
        assert.equal(recordReq.hostRecord, "certd-key.cname");
        return { id: "record-id" };
      },
    } as any;

    await service.challengeCreateFn(
      {
        identifier: {
          value: "www.example.com",
        },
        challenges: [
          {
            type: "dns-01",
          },
        ],
      },
      async () => "key-auth",
      {
        domainsVerifyPlan: {
          "www.example.com": {
            type: "cname",
            domain: "www.example.com",
            mainDomain: "example.com",
            cnameVerifyPlan: {
              domain: "cname.sub.example.com",
              fullRecord: "certd-key.cname.sub.example.com",
              dnsProvider,
            },
          },
        },
      }
    );

    assert.deepEqual(parseCalls, ["www.example.com", "certd-key.cname.sub.example.com"]);
  });

  it("enables proxy mapping when acme directory request fails", async () => {
    const originalRequest = utils.http.request;
    utils.http.request = async () => {
      throw new Error("timeout");
    };

    try {
      const service = new AcmeService({
        userId: 1,
        userContext: {} as any,
        logger: logger as any,
        sslProvider: "google",
        domainParser: {} as any,
      });

      const urlMapping = await service.resolveUrlMapping("https://dv.acme-v02.api.pki.goog/directory");

      assert.equal(urlMapping.enabled, true);
      assert.equal(urlMapping.mappings["dv.acme-v02.api.pki.goog"], "gg.px.certd.handfree.work");
    } finally {
      utils.http.request = originalRequest;
    }
  });

  it("显式配置 reverseProxy 时强制启用 urlMapping，不再依赖直连测试", async () => {
    const originalRequest = utils.http.request;
    let requestCount = 0;
    utils.http.request = async () => {
      requestCount++;
      return {};
    };

    try {
      const service = new AcmeService({
        userId: 1,
        userContext: {} as any,
        logger: logger as any,
        sslProvider: "custom",
        directoryUrl: "https://myca.example.com/directory",
        reverseProxy: "myca-proxy.example.com",
        domainParser: {} as any,
      });

      const urlMapping = await service.resolveUrlMapping("https://myca.example.com/directory");

      // 配置了反向代理地址时直接启用，不进行直连测试
      assert.equal(urlMapping.enabled, true);
      assert.equal(urlMapping.mappings["myca.example.com"], "myca-proxy.example.com");
      assert.equal(requestCount, 0);
    } finally {
      utils.http.request = originalRequest;
    }
  });
});

describe("AcmeService custom directoryUrl", () => {
  it("传入 directoryUrl 时使用自定义ACME端点，不再调用内置目录", async () => {
    const originalRequest = utils.http.request;
    utils.http.request = async () => ({});
    try {
      let recordedDirectoryUrl: string | null = null;
      const { AcmeService: CustomAcmeService } = await esmock("./acme.js", {
        "@certd/acme-client": {
          getDirectoryUrl() {
            throw new Error("不应调用内置目录获取");
          },
          Client: class {
            constructor(opts: any) {
              recordedDirectoryUrl = opts.directoryUrl;
            }
            async createAccount() {}
            getAccountUrl() {
              return "https://myca.example.com/acct/1";
            }
          },
          crypto: {
            createPrivateKey: async () => "account-key",
          },
        },
      });

      const service = new CustomAcmeService({
        userId: 1,
        userContext: {
          async getObj() {
            return { key: "account-key" };
          },
          async setObj() {},
        } as any,
        logger: logger as any,
        sslProvider: "custom",
        directoryUrl: "https://myca.example.com/directory",
        domainParser: {} as any,
      });

      await service.getAcmeClient("user@example.com");

      assert.equal(recordedDirectoryUrl, "https://myca.example.com/directory");
    } finally {
      utils.http.request = originalRequest;
    }
  });

  it("custom 颁发机构未传 directoryUrl 时报错", async () => {
    const { AcmeService: CustomAcmeService } = await esmock("./acme.js", {
      "@certd/acme-client": {
        getDirectoryUrl() {
          throw new Error("内置目录中不存在 custom");
        },
      },
    });

    const service = new CustomAcmeService({
      userId: 1,
      userContext: {} as any,
      logger: logger as any,
      sslProvider: "custom",
      domainParser: {} as any,
    });

    await assert.rejects(() => service.getAcmeClient("user@example.com"), /自定义ACME需要填写Directory URL/);
  });
});

describe("AcmeService AWS ACM 账号与端点", () => {
  const awsDirectoryUrl = "https://acm-acme-enroll.us-east-1.api.aws/11111111-2222-3333-4444-555555555555/directory";

  function createAwsAccount(overrides: any = {}) {
    return {
      accountKey: "account-key",
      accountUri: "https://acm-acme-enroll.us-east-1.api.aws/11111111-2222-3333-4444-555555555555/acct/1",
      caType: "awsacm",
      email: "user@example.com",
      directoryUrl: awsDirectoryUrl,
      ...overrides,
    };
  }

  function createService(sslProvider: string) {
    return new AcmeService({
      userId: 1,
      userContext: {} as any,
      logger: logger as any,
      sslProvider: sslProvider as any,
      domainParser: {} as any,
    });
  }

  async function withRequestCounter(fn: (counter: { count: number }) => Promise<void>) {
    const originalRequest = utils.http.request;
    const counter = { count: 0 };
    utils.http.request = async () => {
      counter.count++;
      return {};
    };
    try {
      await fn(counter);
    } finally {
      utils.http.request = originalRequest;
    }
  }

  function assertNonRetryable(pattern: RegExp) {
    return (error: any) => {
      assert.equal(error instanceof NonRetryableException, true, `应为 NonRetryableException：${error?.message}`);
      assert.match(error.message, pattern);
      return true;
    };
  }

  it("账号的 Directory URL 被改为非 AWS 地址时，下单与吊销都在探测目录之前失败", async () => {
    await withRequestCounter(async counter => {
      const service = createService("awsacm");
      let mappingCalls = 0;
      const originalResolve = service.resolveUrlMapping.bind(service);
      service.resolveUrlMapping = async (url: string) => {
        mappingCalls++;
        return await originalResolve(url);
      };
      const account = createAwsAccount({ directoryUrl: "https://acme.example.com/11111111-2222-3333-4444-555555555555/directory" });

      await assert.rejects(() => service.order({ email: "user@example.com", domains: ["example.com"], csrInfo: {}, acmeAccount: account, preValidated: true } as any), assertNonRetryable(/端点地址无效/));
      await assert.rejects(() => service.revokeCert({ cert: { crt: "CERT", key: "KEY" }, acmeAccount: account }), assertNonRetryable(/端点地址无效/));

      assert.equal(mappingCalls, 0);
      assert.equal(counter.count, 0);
    });
  });

  it("账号地址带首尾空白时使用去空白后的地址构造客户端", async () => {
    const originalRequest = utils.http.request;
    const probedUrls: string[] = [];
    utils.http.request = async (req: any) => {
      probedUrls.push(req.url);
      return {};
    };
    try {
      let recordedDirectoryUrl: string | null = null;
      const { AcmeService: MockedAcmeService } = await esmock("./acme.js", {
        "@certd/acme-client": {
          Client: class {
            constructor(opts: any) {
              recordedDirectoryUrl = opts.directoryUrl;
            }
          },
        },
      });
      const service = new MockedAcmeService({ userId: 1, userContext: {} as any, logger: logger as any, sslProvider: "awsacm", domainParser: {} as any });

      await service.getAcmeClientByAccount(createAwsAccount({ directoryUrl: `  ${awsDirectoryUrl} ` }));

      assert.equal(recordedDirectoryUrl, awsDirectoryUrl);
      // 目录探测走的是打桩后的请求，没有发出真实网络请求
      assert.deepEqual(probedUrls, [awsDirectoryUrl]);
    } finally {
      utils.http.request = originalRequest;
    }
  });

  it("AWS ACM 任务搭配其他颁发机构的账号时失败", async () => {
    await withRequestCounter(async counter => {
      const service = createService("awsacm");
      const account = createAwsAccount({ caType: "letsencrypt", directoryUrl: "https://acme-v02.api.letsencrypt.org/directory" });

      await assert.rejects(() => service.getAcmeClientByAccount(account), assertNonRetryable(/不匹配/));
      assert.equal(counter.count, 0);
    });
  });

  it("其他颁发机构的任务搭配 AWS ACM 账号时失败", async () => {
    await withRequestCounter(async counter => {
      const service = createService("letsencrypt");

      await assert.rejects(() => service.getAcmeClientByAccount(createAwsAccount()), assertNonRetryable(/不匹配/));
      await assert.rejects(() => service.revokeCert({ cert: { crt: "CERT", key: "KEY" }, acmeAccount: createAwsAccount() }), assertNonRetryable(/不匹配/));
      assert.equal(counter.count, 0);
    });
  });

  it("不带账号吊销 AWS ACM 证书时，无论证书是否有私钥都提示需要通过 ACME 账号", async () => {
    await withRequestCounter(async counter => {
      const service = createService("awsacm");

      await assert.rejects(() => service.revokeCert({ cert: { crt: "CERT", key: "KEY" } }), /AWS ACM 需要通过 ACME 账号/);
      await assert.rejects(() => service.revokeCert({ cert: { crt: "CERT", key: "" } }), /AWS ACM 需要通过 ACME 账号/);
      assert.equal(counter.count, 0);
    });
  });

  it("不带账号时获取 AWS ACM 目录地址给出明确错误", () => {
    const service = createService("awsacm");

    assert.throws(() => service.getDirectoryUrl(), /AWS ACM 需要通过 ACME 账号/);
  });
});

describe("AcmeService AWS ACM 预验证下单", () => {
  const awsDirectoryUrl = "https://acm-acme-enroll.us-east-1.api.aws/11111111-2222-3333-4444-555555555555/directory";
  const leDirectoryUrl = "https://acme-v02.api.letsencrypt.org/directory";

  function createAccount(caType: string, directoryUrl: string) {
    return {
      accountKey: "account-key",
      accountUri: `${directoryUrl.replace(/\/directory$/, "")}/acct/1`,
      caType,
      email: "user@example.com",
      directoryUrl,
    };
  }

  /**
   * esmock 替换 acme-client 的 Client：记录构造参数与 auto 选项，auto 的行为由 autoImpl 决定；
   * 目录探测走打桩后的 utils.http.request，不发出真实网络请求
   */
  async function createMockedService(options: { sslProvider: string; maxCheckRetryCount?: number; autoImpl?: (opts: any) => Promise<any> }) {
    const recorded = { clientOpts: [] as any[], autoOpts: [] as any[] };
    const { AcmeService: MockedAcmeService } = await esmock("./acme.js", {
      "@certd/acme-client": {
        Client: class {
          constructor(opts: any) {
            recorded.clientOpts.push(opts);
          }
          async auto(opts: any) {
            recorded.autoOpts.push(opts);
            if (options.autoImpl) {
              return await options.autoImpl(opts);
            }
            return "CERT";
          }
          getAccountUrl() {
            return "https://ca.example/acct/1";
          }
        },
      },
    });
    const service = new MockedAcmeService({
      userId: 1,
      userContext: {
        async getObj() {
          return { key: "account-key", accountUrl: "https://ca.example/acct/1" };
        },
        async setObj() {},
      } as any,
      logger: logger as any,
      sslProvider: options.sslProvider as any,
      maxCheckRetryCount: options.maxCheckRetryCount,
      domainParser: {} as any,
    });
    return { service, recorded };
  }

  async function withStubbedProbe(fn: () => Promise<void>) {
    const originalRequest = utils.http.request;
    utils.http.request = async () => ({});
    try {
      await fn();
    } finally {
      utils.http.request = originalRequest;
    }
  }

  function orderPreValidated(service: any, domains: string[]) {
    return service.order({
      email: "user@example.com",
      domains,
      csrInfo: {},
      privateKeyType: "ec_384",
      acmeAccount: createAccount("awsacm", awsDirectoryUrl),
      preValidated: true,
    });
  }

  function firstLine(message: string) {
    return message.split("\n")[0];
  }

  function assertWrapped(check: (message: string) => void) {
    return (error: any) => {
      assert.equal(error instanceof NonRetryableException, true, `应为 NonRetryableException：${error?.message}`);
      check(error.message);
      return true;
    };
  }

  it("预验证下单不要求 DNS 授权，向 auto 传入授权检查与限流重试选项", async () => {
    await withStubbedProbe(async () => {
      const { service, recorded } = await createMockedService({ sslProvider: "awsacm" });

      const cert = await orderPreValidated(service, ["example.com"]);

      assert.equal(cert.crt, "CERT");
      assert.equal(recorded.autoOpts.length, 1);
      assert.equal(recorded.autoOpts[0].requireValidAuthorizations, true);
      assert.deepEqual(recorded.autoOpts[0].finalizeRateLimitRetry, { maxRetries: 3, delayMs: 6000, jitterMs: 3000 });
    });
  });

  it("非预验证下单不传授权检查与限流重试选项", async () => {
    await withStubbedProbe(async () => {
      const { service, recorded } = await createMockedService({ sslProvider: "letsencrypt" });

      await service.order({
        email: "user@example.com",
        domains: ["example.com"],
        csrInfo: {},
        dnsProvider: {},
        acmeAccount: createAccount("letsencrypt", leDirectoryUrl),
      });

      assert.equal(recorded.autoOpts.length, 1);
      assert.equal(recorded.autoOpts[0].requireValidAuthorizations, undefined);
      assert.equal(recorded.autoOpts[0].finalizeRateLimitRetry, undefined);
    });
  });

  it("授权未通过时只列出未通过的域名，并附带文档与控制台链接", async () => {
    await withStubbedProbe(async () => {
      const { service } = await createMockedService({
        sslProvider: "awsacm",
        autoImpl: async () => {
          throw new AuthorizationNotValidError(["*.example.com"]);
        },
      });

      await assert.rejects(
        () => orderPreValidated(service, ["example.com", "*.example.com"]),
        assertWrapped(message => {
          assert.match(firstLine(message), /\*\.example\.com/);
          assert.doesNotMatch(firstLine(message).replace("*.example.com", ""), /example\.com/);
          assert.ok(message.includes(AWS_ACM_LINKS.domainValidationDoc), message);
          assert.ok(message.includes(AWS_ACM_LINKS.console), message);
        })
      );
    });
  });

  it("订单变为 invalid 时保留颁发机构的原因，并提示检查 CNAME 记录", async () => {
    await withStubbedProbe(async () => {
      const { service } = await createMockedService({
        sslProvider: "awsacm",
        autoImpl: async () => {
          throw new Error("校验失败：Order is invalid because domain validation is not found");
        },
      });

      await assert.rejects(
        () => orderPreValidated(service, ["example.com", "www.example.com"]),
        assertWrapped(message => {
          assert.match(firstLine(message), /example\.com.*www\.example\.com/);
          assert.ok(message.includes("Order is invalid because domain validation is not found"), message);
          assert.match(message, /CNAME/);
        })
      );
    });
  });

  it("下单被拒绝时原因带上 HTTP 状态码与问题类型，并给出域名验证排查引导", async () => {
    await withStubbedProbe(async () => {
      const { service } = await createMockedService({
        sslProvider: "awsacm",
        autoImpl: async () => {
          throw new AcmeApiError("No valid domain validation for identifiers: [example.com]", 403, "urn:ietf:params:acme:error:rejectedIdentifier", "No valid domain validation for identifiers: [example.com]");
        },
      });

      await assert.rejects(
        () => orderPreValidated(service, ["example.com"]),
        assertWrapped(message => {
          assert.ok(message.includes("No valid domain validation for identifiers: [example.com]（HTTP 403，urn:ietf:params:acme:error:rejectedIdentifier）"), message);
          assert.match(message, /CNAME/);
          assert.ok(message.includes(AWS_ACM_LINKS.domainValidationDoc), message);
        })
      );
    });
  });

  it("下单被 HTTP 层以 429 拒绝时，原因取响应正文里颁发机构的说明并带上状态码与问题类型", async () => {
    await withStubbedProbe(async () => {
      const { service } = await createMockedService({
        sslProvider: "awsacm",
        autoImpl: async () => {
          throw new HttpError({
            name: "AxiosError",
            message: "Request failed with status code 429",
            response: { status: 429, data: { type: "urn:ietf:params:acme:error:rateLimited", detail: "Rate exceeded" }, headers: {} },
            config: { url: "https://acm-acme-enroll.us-east-1.api.aws/00000000-0000-0000-0000-000000000000/new-order", method: "post" },
          });
        },
      });

      await assert.rejects(
        () => orderPreValidated(service, ["example.com"]),
        assertWrapped(message => {
          assert.ok(message.includes("Rate exceeded（HTTP 429，urn:ietf:params:acme:error:rateLimited）"), message);
          assert.match(message, /限流/);
        })
      );
    });
  });

  it("提交签发被拒绝（如 IAM 显式拒绝）时，排查引导包含确认加密算法被端点允许", async () => {
    await withStubbedProbe(async () => {
      const { service } = await createMockedService({
        sslProvider: "awsacm",
        autoImpl: async () => {
          throw new HttpError({
            name: "AxiosError",
            message: "Request failed with status code 403",
            response: { status: 403, data: { type: "urn:ietf:params:acme:error:unauthorized", detail: "explicit deny in an identity-based policy" }, headers: {} },
            config: { url: "https://acm-acme-enroll.us-east-1.api.aws/00000000-0000-0000-0000-000000000000/finalize/1", method: "post" },
          });
        },
      });

      await assert.rejects(
        () => orderPreValidated(service, ["example.com"]),
        assertWrapped(message => {
          assert.ok(message.includes("explicit deny in an identity-based policy（HTTP 403，urn:ietf:params:acme:error:unauthorized）"), message);
          assert.match(message, /加密算法.*端点/);
        })
      );
    });
  });

  it("CSR 被拒绝时给出加密算法引导，不给域名验证排查步骤", async () => {
    await withStubbedProbe(async () => {
      const { service } = await createMockedService({
        sslProvider: "awsacm",
        autoImpl: async () => {
          throw new AcmeApiError("Disallowed Key Usage: keyEncipherment", 400, "urn:ietf:params:acme:error:badCSR", "Disallowed Key Usage: keyEncipherment");
        },
      });

      await assert.rejects(
        () => orderPreValidated(service, ["example.com"]),
        assertWrapped(message => {
          assert.match(firstLine(message), /example\.com/);
          assert.ok(message.includes("Disallowed Key Usage: keyEncipherment（HTTP 400，urn:ietf:params:acme:error:badCSR）"), message);
          assert.match(message, /加密算法/);
          assert.doesNotMatch(message, /CNAME|域名验证」状态/);
          assert.ok(message.includes(AWS_ACM_LINKS.troubleshootingDoc), message);
        })
      );
    });
  });

  it("等待签发超时时提示调大「检查解析重试次数」且最少按 9 次处理", async () => {
    await withStubbedProbe(async () => {
      const { service } = await createMockedService({
        sslProvider: "awsacm",
        autoImpl: async () => {
          throw new Error("[undefined] Operation is pending or processing（当前仍然在等待状态）");
        },
      });

      await assert.rejects(
        () => orderPreValidated(service, ["example.com"]),
        assertWrapped(message => {
          assert.ok(message.includes("Operation is pending or processing"), message);
          assert.match(message, /检查解析重试次数/);
          assert.match(message, /低于 9 时按 9 处理/);
        })
      );
    });
  });

  it("提交签发限流重试用尽时说明被限流，并提示错开运行时间", async () => {
    await withStubbedProbe(async () => {
      const { service } = await createMockedService({
        sslProvider: "awsacm",
        autoImpl: async () => {
          throw new FinalizeRateLimitedError(3, "Rate exceeded");
        },
      });

      await assert.rejects(
        () => orderPreValidated(service, ["example.com"]),
        assertWrapped(message => {
          assert.match(message, /限流/);
          assert.ok(message.includes("Rate exceeded"), message);
          assert.match(message, /错开/);
        })
      );
    });
  });

  it("订单提交签发后变为 invalid 且问题类型为 badCSR 时，原因带问题类型并给出加密算法引导", async () => {
    // 用真实的 acme-client 查询订单得到错误，确认问题类型能从订单的 error 字段一路传到错误信息
    const realClient: any = new Client({
      directoryUrl: "https://ca.example/directory",
      accountKey: await acmeCrypto.createPrivateRsaKey(),
      backoffAttempts: 1,
      logger: { info: () => {} },
    });
    realClient.api.apiRequest = async () => ({
      data: { status: "invalid", error: { type: "urn:ietf:params:acme:error:badCSR", detail: "Key usage rejected" } },
    });
    const orderError = await realClient.waitForValidStatus({ url: "https://ca.example/order/1" }).catch((e: any) => e);

    await withStubbedProbe(async () => {
      const { service } = await createMockedService({
        sslProvider: "awsacm",
        autoImpl: async () => {
          throw orderError;
        },
      });

      await assert.rejects(
        () => orderPreValidated(service, ["example.com"]),
        assertWrapped(message => {
          assert.ok(message.includes("校验失败：Key usage rejected（urn:ietf:params:acme:error:badCSR）"), message);
          assert.match(message, /加密算法/);
          assert.doesNotMatch(message, /CNAME|域名验证」状态/);
        })
      );
    });
  });

  it("提交签发限流重试用尽时，原因补上问题类型，HTTP 状态码不重复", async () => {
    await withStubbedProbe(async () => {
      const lastRateLimit = new HttpError({
        name: "AxiosError",
        message: "Request failed with status code 429",
        response: { status: 429, data: { type: "urn:ietf:params:acme:error:rateLimited", detail: "Slow down" }, headers: {} },
        config: { url: "https://acm-acme-enroll.us-east-1.api.aws/00000000-0000-0000-0000-000000000000/finalize/1", method: "post" },
      });
      const { service } = await createMockedService({
        sslProvider: "awsacm",
        autoImpl: async () => {
          throw new FinalizeRateLimitedError(3, "Slow down", lastRateLimit);
        },
      });

      await assert.rejects(
        () => orderPreValidated(service, ["example.com"]),
        assertWrapped(message => {
          assert.ok(message.includes("已在同一订单上重试 3 次仍被限流：Slow down（urn:ietf:params:acme:error:rateLimited）"), message);
          assert.equal(message.split("HTTP 429").length - 1, 1, message);
        })
      );
    });
  });

  it("订单变为 invalid 且 error 只有问题类型时，原因里问题类型只出现一次并给出加密算法引导", async () => {
    const realClient: any = new Client({
      directoryUrl: "https://ca.example/directory",
      accountKey: await acmeCrypto.createPrivateRsaKey(),
      backoffAttempts: 1,
      logger: { info: () => {} },
    });
    realClient.api.apiRequest = async () => ({
      data: { status: "invalid", error: { type: "urn:ietf:params:acme:error:badCSR" } },
    });
    const orderError = await realClient.waitForValidStatus({ url: "https://ca.example/order/1" }).catch((e: any) => e);

    await withStubbedProbe(async () => {
      const { service } = await createMockedService({
        sslProvider: "awsacm",
        autoImpl: async () => {
          throw orderError;
        },
      });

      await assert.rejects(
        () => orderPreValidated(service, ["example.com"]),
        assertWrapped(message => {
          assert.ok(message.includes("原因：校验失败：urn:ietf:params:acme:error:badCSR\n"), message);
          assert.equal(message.split("urn:ietf:params:acme:error:badCSR").length - 1, 1, message);
          assert.doesNotMatch(message, /HTTP 200/);
          assert.match(message, /加密算法/);
          assert.doesNotMatch(message, /CNAME|域名验证」状态/);
        })
      );
    });
  });

  it("用户取消时原样抛出 CancelError", async () => {
    await withStubbedProbe(async () => {
      const { service } = await createMockedService({
        sslProvider: "awsacm",
        autoImpl: async () => {
          throw new CancelError("用户取消");
        },
      });

      await assert.rejects(
        () => orderPreValidated(service, ["example.com"]),
        (error: any) => {
          assert.equal(error.name, "CancelError");
          assert.equal(error instanceof NonRetryableException, false);
          return true;
        }
      );
    });
  });

  it("AWS ACM 默认配置下签发等待次数按 9 次，配置更大时照用", async () => {
    await withStubbedProbe(async () => {
      const defaults = await createMockedService({ sslProvider: "awsacm" });
      await defaults.service.getAcmeClientByAccount(createAccount("awsacm", awsDirectoryUrl));
      assert.equal(defaults.recorded.clientOpts[0].backoffAttempts, 9);

      const low = await createMockedService({ sslProvider: "awsacm", maxCheckRetryCount: 6 });
      await low.service.getAcmeClientByAccount(createAccount("awsacm", awsDirectoryUrl));
      assert.equal(low.recorded.clientOpts[0].backoffAttempts, 9);

      const configured = await createMockedService({ sslProvider: "awsacm", maxCheckRetryCount: 12 });
      await configured.service.getAcmeClientByAccount(createAccount("awsacm", awsDirectoryUrl));
      assert.equal(configured.recorded.clientOpts[0].backoffAttempts, 12);
    });
  });

  it("其他颁发机构的签发等待次数仍为 6", async () => {
    await withStubbedProbe(async () => {
      const byAccount = await createMockedService({ sslProvider: "letsencrypt" });
      await byAccount.service.getAcmeClientByAccount(createAccount("letsencrypt", leDirectoryUrl));
      assert.equal(byAccount.recorded.clientOpts[0].backoffAttempts, 6);

      const byEmail = await createMockedService({ sslProvider: "letsencrypt" });
      await byEmail.service.getAcmeClient("user@example.com");
      assert.equal(byEmail.recorded.clientOpts[0].backoffAttempts, 6);
    });
  });
});
