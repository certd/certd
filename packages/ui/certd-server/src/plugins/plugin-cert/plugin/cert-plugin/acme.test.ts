import assert from "assert";
import esmock from "esmock";
import { utils } from "@certd/basic";
import { NonRetryableException } from "@certd/lib-server";
import { Client } from "@certd/acme-client";
import { AcmeService } from "./acme.js";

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

  function createService(sslProvider: "awsacm" | "letsencrypt", maxCheckRetryCount?: number) {
    return new AcmeService({ userId: 1, userContext: {} as any, logger: logger as any, sslProvider, maxCheckRetryCount, domainParser: {} as any });
  }

  it("端点格式校验、颁发机构与账号配对检查、无账号报错均在探测目录前失败且不发网络请求", async () => {
    const origReq = utils.http.request;
    let reqCount = 0;
    utils.http.request = async () => { reqCount++; return {}; };
    try {
      const awsService = new AcmeService({ userId: 1, userContext: {} as any, logger: logger as any, sslProvider: "awsacm", domainParser: {} as any });
      const badAccount = makeAccount("awsacm", "https://acme.example.com/11111111-2222-3333-4444-555555555555/directory");
      await assert.rejects(() => awsService.order({ email: "user@example.com", domains: ["example.com"], csrInfo: {}, acmeAccount: badAccount }), assertNonRetryable(m => assert.match(m, /端点地址无效/)));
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

  it("账号地址去首尾空白；轮询次数 AWS ACM 至少 9 次，其他颁发机构默认 6 次", async () => {
    const origReq = utils.http.request;
    utils.http.request = async () => ({});
    try {
      const aws = await createService("awsacm").getAcmeClientByAccount(makeAccount("awsacm", `  ${awsUrl} `));
      assert.equal(aws["opts"].directoryUrl, awsUrl);
      assert.equal(aws["opts"].backoffAttempts, 9);
      const high = await createService("awsacm", 12).getAcmeClientByAccount(makeAccount());
      assert.equal(high["opts"].backoffAttempts, 12);
      const le = await createService("letsencrypt").getAcmeClientByAccount(makeAccount("letsencrypt", leUrl));
      assert.equal(le["opts"].backoffAttempts, 6);
    } finally {
      utils.http.request = origReq;
    }
  });

  function prepareOrder(status: string, authzStatus: string) {
    const service = createService("awsacm");
    const calls: string[] = [];
    const client = new Client({ directoryUrl: awsUrl, accountKey: "account-key", accountUrl: makeAccount().accountUri, logger });
    service.getAcmeClientByAccount = async () => client;
    const order = { status, url: "order", finalize: "finalize", authorizations: ["auth1", "auth2"] };
    client["api"].createOrder = async (payload: { identifiers: { value: string }[] }) => {
      calls.push("order");
      assert.deepEqual(payload.identifiers, [{ type: "dns", value: "example.com" }, { type: "dns", value: "*.example.com" }]);
      return { data: order, headers: { location: order.url } };
    };
    client["api"].getAuthorization = async (url: string) => {
      calls.push(url);
      return { data: { identifier: { value: "example.com" }, wildcard: url === "auth2", status: url === "auth2" ? authzStatus : "valid" } };
    };
    client["api"].apiRequest = async (url: string) => {
      calls.push(url);
      if (url === "order") return { data: { status: "ready" } };
      if (url === "finalize") return { data: { status: "valid", certificate: "cert" } };
      if (url === "cert") return { data: "CERT" };
      throw new Error("不应发起挑战或停用授权");
    };
    const run = () => service.order({ email: "user@example.com", domains: ["example.com", "*.example.com"], csrInfo: {}, privateKeyType: "ec_256", acmeAccount: makeAccount() });
    return { calls, run, service };
  }

  it("预验证下单后直接签发并下载，pending 订单先等到 ready", async () => {
    for (const status of ["ready", "pending"]) {
      const { calls, run } = prepareOrder(status, "valid");
      const cert = await run();
      assert.equal(cert.crt, "CERT");
      const expected = ["order", "auth1", "auth2"];
      if (status === "pending") expected.push("order");
      assert.deepEqual(calls, [...expected, "finalize", "cert"]);
    }
  });

  it("任一授权未通过时停止，不触发挑战、停用授权或提交签发", async () => {
    const { calls, run } = prepareOrder("pending", "pending");
    await assert.rejects(run, assertNonRetryable(message => assert.match(message, /预验证/)));
    assert.deepEqual(calls, ["order", "auth1", "auth2"]);
  });

  it("已取消的任务不下单", async () => {
    const { service, calls, run } = prepareOrder("ready", "valid");
    service.options.signal = AbortSignal.abort();
    await assert.rejects(run, { name: "CancelError" });
    assert.deepEqual(calls, []);
  });
});
