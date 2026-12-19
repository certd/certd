import assert from "assert";
import esmock from "esmock";
import { HttpError, utils } from "@certd/basic";
import { NonRetryableException } from "@certd/lib-server";
import { AcmeApiError, AuthorizationNotValidError, CancelError, crypto as acmeCrypto, FinalizeRateLimitedError } from "@certd/acme-client";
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

describe("AcmeService AWS ACM", () => {
  const awsUrl = "https://acm-acme-enroll.us-east-1.api.aws/11111111-2222-3333-4444-555555555555/directory";
  const leUrl = "https://acme-v02.api.letsencrypt.org/directory";
  const makeAccount = (caType = "awsacm", directoryUrl = awsUrl, overrides: any = {}) => ({
    accountKey: "account-key",
    accountUri: `${directoryUrl.replace(/\/directory$/, "")}/acct/1`,
    caType,
    email: "user@example.com",
    directoryUrl,
    ...overrides,
  });
  const assertNonRetryable = (check: (message: string) => void) => (err: any) => {
    assert.equal(err instanceof NonRetryableException, true, `应为 NonRetryableException：${err?.message}`);
    check(err.message);
    return true;
  };

  let MockedAcmeService: any;
  let recorded = { clientOpts: [] as any[], autoOpts: [] as any[] };
  let autoImpl: ((opts: any) => Promise<any>) | undefined;
  let sharedKeyPem: Promise<string> | null = null;
  const getSharedKey = () => (sharedKeyPem ??= acmeCrypto.createPrivateEcdsaKey("P-256").then(buf => buf.toString()));

  async function createMockedService(sslProvider: string, opts: { maxCheckRetryCount?: number; autoImpl?: (opts: any) => Promise<any> } = {}) {
    if (!MockedAcmeService) {
      ({ AcmeService: MockedAcmeService } = await esmock("./acme.js", {
        "@certd/acme-client": {
          Client: class {
            constructor(cOpts: any) { recorded.clientOpts.push(cOpts); }
            async auto(aOpts: any) {
              recorded.autoOpts.push(aOpts);
              return autoImpl ? await autoImpl(aOpts) : "CERT";
            }
            getAccountUrl() { return "https://ca.example/acct/1"; }
          },
        },
      }));
    }
    recorded = { clientOpts: [], autoOpts: [] };
    autoImpl = opts.autoImpl;
    return new MockedAcmeService({
      userId: 1,
      userContext: { async getObj() { return { key: "account-key", accountUrl: "https://ca.example/acct/1" }; }, async setObj() {} } as any,
      logger: logger as any,
      sslProvider: sslProvider as any,
      maxCheckRetryCount: opts.maxCheckRetryCount,
      domainParser: {} as any,
    });
  }

  async function orderPreValidated(service: any, domains: string[]) {
    return service.order({
      email: "user@example.com",
      domains,
      csrInfo: {},
      privateKeyType: "ec_256",
      reusePrivateKey: await getSharedKey(),
      acmeAccount: makeAccount(),
      preValidated: true,
    });
  }

  it("端点格式校验、颁发机构与账号配对检查、无账号报错均在探测目录前失败且不发网络请求", async () => {
    const origReq = utils.http.request;
    let reqCount = 0;
    utils.http.request = async () => { reqCount++; return {}; };
    try {
      const awsService = new AcmeService({ userId: 1, userContext: {} as any, logger: logger as any, sslProvider: "awsacm", domainParser: {} as any });
      const badAccount = makeAccount("awsacm", "https://acme.example.com/11111111-2222-3333-4444-555555555555/directory");
      await assert.rejects(() => awsService.order({ email: "user@example.com", domains: ["example.com"], csrInfo: {}, acmeAccount: badAccount, preValidated: true } as any), assertNonRetryable(m => assert.match(m, /端点地址无效/)));
      await assert.rejects(() => awsService.revokeCert({ cert: { crt: "CERT", key: "KEY" }, acmeAccount: badAccount }), assertNonRetryable(m => assert.match(m, /端点地址无效/)));
      await assert.rejects(() => awsService.getAcmeClientByAccount(makeAccount("letsencrypt", leUrl)), assertNonRetryable(m => assert.match(m, /不匹配/)));
      await assert.rejects(() => awsService.revokeCert({ cert: { crt: "CERT", key: "KEY" } }), /AWS ACM 需要通过 ACME 账号/);
      await assert.rejects(() => awsService.revokeCert({ cert: { crt: "CERT", key: "" } }), /AWS ACM 需要通过 ACME 账号/);
      assert.throws(() => awsService.getDirectoryUrl(), /AWS ACM 需要通过 ACME 账号/);

      const leService = new AcmeService({ userId: 1, userContext: {} as any, logger: logger as any, sslProvider: "letsencrypt", domainParser: {} as any });
      await assert.rejects(() => leService.getAcmeClientByAccount(makeAccount()), assertNonRetryable(m => assert.match(m, /不匹配/)));
      await assert.rejects(() => leService.revokeCert({ cert: { crt: "CERT", key: "KEY" }, acmeAccount: makeAccount() }), assertNonRetryable(m => assert.match(m, /不匹配/)));

      assert.equal(reqCount, 0);
    } finally {
      utils.http.request = origReq;
    }
  });

  it("账号地址去首尾空白且跳过多余目录探测；轮询次数 AWS ACM 至少 9 次，其他颁发机构默认 6 次", async () => {
    const origReq = utils.http.request;
    const probedUrls: string[] = [];
    utils.http.request = async (req: any) => { probedUrls.push(req.url); return {}; };
    try {
      const awsDefault = await createMockedService("awsacm");
      await awsDefault.getAcmeClientByAccount(makeAccount("awsacm", `  ${awsUrl} `));
      assert.equal(recorded.clientOpts[0].directoryUrl, awsUrl);
      assert.equal(recorded.clientOpts[0].backoffAttempts, 9);
      assert.deepEqual(probedUrls, []);

      const awsHigh = await createMockedService("awsacm", { maxCheckRetryCount: 12 });
      await awsHigh.getAcmeClientByAccount(makeAccount());
      assert.equal(recorded.clientOpts[0].backoffAttempts, 12);

      const le = await createMockedService("letsencrypt");
      await le.getAcmeClientByAccount(makeAccount("letsencrypt", leUrl));
      assert.equal(recorded.clientOpts[0].backoffAttempts, 6);
    } finally {
      utils.http.request = origReq;
    }
  });

  it("预验证下单传授权检查与限流重试参数，非预验证下单不传", async () => {
    const origReq = utils.http.request;
    utils.http.request = async () => ({});
    try {
      const aws = await createMockedService("awsacm");
      const cert = await orderPreValidated(aws, ["example.com"]);
      assert.equal(cert.crt, "CERT");
      assert.equal(recorded.autoOpts[0].requireValidAuthorizations, true);
      assert.deepEqual(recorded.autoOpts[0].finalizeRateLimitRetry, { maxRetries: 3, delayMs: 6000, jitterMs: 3000 });

      const le = await createMockedService("letsencrypt");
      await le.order({ email: "user@example.com", domains: ["example.com"], csrInfo: {}, privateKeyType: "ec_256", reusePrivateKey: await getSharedKey(), dnsProvider: {}, acmeAccount: makeAccount("letsencrypt", leUrl) });
      assert.equal(recorded.autoOpts[0].requireValidAuthorizations, undefined);
      assert.equal(recorded.autoOpts[0].finalizeRateLimitRetry, undefined);
    } finally {
      utils.http.request = origReq;
    }
  });

  it("预验证各类失败按错误类型附状态码、问题类型与对应排查引导；用户取消原样抛出", async () => {
    const httpErr = (status: number, type: string, detail: string) =>
      new HttpError({ name: "AxiosError", message: `Request failed with status code ${status}`, response: { status, data: { type, detail }, headers: {} }, config: { url: awsUrl, method: "post" } });

    const cases: [string[], any, (msg: string) => void][] = [
      [["example.com", "*.example.com"], new AuthorizationNotValidError(["*.example.com"]), m => { const l0 = m.split("\n")[0]; assert.match(l0, /\*\.example\.com/); assert.doesNotMatch(l0.replace("*.example.com", ""), /example\.com/); assert.ok(m.includes(AWS_ACM_LINKS.domainValidationDoc) && m.includes(AWS_ACM_LINKS.console)); }],
      [["example.com"], new AcmeApiError("No valid domain validation", 403, "urn:ietf:params:acme:error:rejectedIdentifier", "No valid domain validation"), m => { assert.ok(m.includes("No valid domain validation（HTTP 403，urn:ietf:params:acme:error:rejectedIdentifier）")); assert.match(m, /CNAME/); }],
      [["example.com"], new AcmeApiError("Disallowed Key Usage", 400, "urn:ietf:params:acme:error:badCSR", "Disallowed Key Usage"), m => { assert.ok(m.includes("Disallowed Key Usage（HTTP 400，urn:ietf:params:acme:error:badCSR）")); assert.match(m, /加密算法/); assert.doesNotMatch(m, /CNAME|域名验证」状态/); assert.ok(m.includes(AWS_ACM_LINKS.troubleshootingDoc)); }],
      [["example.com"], httpErr(403, "urn:ietf:params:acme:error:unauthorized", "explicit deny in an identity-based policy"), m => { assert.ok(m.includes("explicit deny in an identity-based policy（HTTP 403，urn:ietf:params:acme:error:unauthorized）")); assert.match(m, /加密算法.*端点/); }],
      [["example.com"], Object.assign(new Error("校验失败：urn:ietf:params:acme:error:badCSR"), { type: "urn:ietf:params:acme:error:badCSR" }), m => { assert.ok(m.includes("原因：校验失败：urn:ietf:params:acme:error:badCSR\n")); assert.equal(m.split("urn:ietf:params:acme:error:badCSR").length - 1, 1); assert.doesNotMatch(m, /HTTP 200|CNAME/); }],
      [["example.com"], new Error("Operation is pending or processing"), m => { assert.match(m, /检查解析重试次数/); assert.match(m, /低于 9 时按 9 处理/); }],
      [["example.com"], new FinalizeRateLimitedError(3, "Slow down", httpErr(429, "urn:ietf:params:acme:error:rateLimited", "Slow down")), m => { assert.ok(m.includes("已在同一订单上重试 3 次仍被限流：Slow down（urn:ietf:params:acme:error:rateLimited）")); assert.equal(m.split("HTTP 429").length - 1, 1); assert.match(m, /错开/); }],
    ];

    for (const [domains, err, check] of cases) {
      const svc = await createMockedService("awsacm", { autoImpl: async () => { throw err; } });
      await assert.rejects(() => orderPreValidated(svc, domains), assertNonRetryable(check));
    }

    const cancelSvc = await createMockedService("awsacm", { autoImpl: async () => { throw new CancelError("用户取消"); } });
    await assert.rejects(() => orderPreValidated(cancelSvc, ["example.com"]), (err: any) => err.name === "CancelError" && !(err instanceof NonRetryableException));
  });
});
