import assert from "assert";
import { utils } from "@certd/basic";
import { NonRetryableException } from "@certd/lib-server";
import { CertApplyPlugin } from "./apply.js";
import { AcmeService } from "./acme.js";
import { CancelError } from "@certd/acme-client";

describe("CertApplyPlugin dns-persist verify plan", () => {
  it("builds dns-persist fallback values from the ACME account issuer", () => {
    const plugin: any = new CertApplyPlugin();

    const recordValue = plugin.buildDnsPersistRecordValue("https://pki.goog/acct/12345678", true, undefined, "pki.goog");

    assert.equal(recordValue, "pki.goog; accounturi=https://pki.goog/acct/12345678; policy=wildcard");
  });

  it("keeps dns-persist entries when building mixed domain verify plans", async () => {
    const plugin: any = new CertApplyPlugin();
    plugin.acme = {
      options: {
        domainParser: {
          async parse(domain: string) {
            return domain;
          },
        },
      },
    };

    const plan = await plugin.createDomainsVerifyPlan(
      ["*.handfree.work"],
      {
        "handfree.work": {
          domain: "handfree.work",
          type: "dns-persist",
          dnsPersistVerifyPlan: {
            "handfree.work": {
              domain: "handfree.work",
              status: "valid",
              hostRecord: "_validation-persist",
              recordValue: "letsencrypt.org; accounturi=https://acme.example/acct/1; policy=wildcard",
              accountUri: "https://acme.example/acct/1",
            },
          },
        },
      },
      {
        accountKey: "private-key",
        accountUri: "https://acme.example/acct/1",
        caType: "letsencrypt_staging",
        email: "user@example.com",
        directoryUrl: "https://acme-staging-v02.api.letsencrypt.org/directory",
      }
    );

    assert.equal(plan["handfree.work"].type, "dns-persist");
    assert.equal(plan["handfree.work"].dnsPersistVerifyPlan?.hostRecord, "_validation-persist");
    assert.equal(plan["handfree.work"].dnsPersistVerifyPlan?.recordValue, "letsencrypt.org; accounturi=https://acme.example/acct/1; policy=wildcard");
  });
});

describe("CertApplyPlugin certificate apply retry", () => {
  it("retries once by default", async () => {
    const plugin: any = new CertApplyPlugin();
    let orderCount = 0;
    const waitTimes: number[] = [];
    const error = new Error("apply failed");
    plugin.logger = { warn() {} };
    plugin.acme = {
      async order() {
        orderCount++;
        throw error;
      },
    };

    const originalSleep = utils.sleep;
    utils.sleep = async (waitTime: number) => {
      waitTimes.push(waitTime);
    };

    try {
      await assert.rejects(plugin.orderWithRetry({}), error);
      assert.equal(orderCount, 2);
      assert.deepEqual(waitTimes, [30_000]);
    } finally {
      utils.sleep = originalSleep;
    }
  });

  it("retries after a 30-second cooldown and succeeds before reaching the limit", async () => {
    const plugin: any = new CertApplyPlugin();
    let orderCount = 0;
    const waitTimes: number[] = [];
    plugin.certApplyRetryCount = 2;
    plugin.logger = { warn() {} };
    plugin.acme = {
      async order() {
        orderCount++;
        if (orderCount < 3) {
          throw new Error(`apply failed ${orderCount}`);
        }
        return { crt: "certificate", key: "private-key" };
      },
    };
    const originalSleep = utils.sleep;
    utils.sleep = async (waitTime: number) => {
      waitTimes.push(waitTime);
    };

    try {
      const cert = await plugin.orderWithRetry({});

      assert.deepEqual(cert, { crt: "certificate", key: "private-key" });
      assert.equal(orderCount, 3);
      assert.deepEqual(waitTimes, [30_000, 30_000]);
    } finally {
      utils.sleep = originalSleep;
    }
  });

  it("throws the last error after reaching the retry limit", async () => {
    const plugin: any = new CertApplyPlugin();
    let orderCount = 0;
    const error = new Error("apply failed");
    plugin.certApplyRetryCount = 1;
    plugin.logger = { warn() {} };
    plugin.acme = {
      async order() {
        orderCount++;
        throw error;
      },
    };
    const originalSleep = utils.sleep;
    utils.sleep = async () => {};

    try {
      await assert.rejects(plugin.orderWithRetry({}), error);
      assert.equal(orderCount, 2);
    } finally {
      utils.sleep = originalSleep;
    }
  });

  it("does not retry a cancelled apply", async () => {
    const plugin: any = new CertApplyPlugin();
    let orderCount = 0;
    const error: any = new Error("cancelled");
    error.name = "CancelError";
    plugin.certApplyRetryCount = 2;
    plugin.logger = { warn() {} };
    plugin.acme = {
      async order() {
        orderCount++;
        throw error;
      },
    };

    await assert.rejects(plugin.orderWithRetry({}), error);
    assert.equal(orderCount, 1);
  });

  it("throws a non-retryable error for wildcard and normal domain conflicts", async () => {
    const plugin: any = new CertApplyPlugin();
    let orderCount = 0;
    const message = "example.com is redundant with a wildcard domain in the same request";
    plugin.certApplyRetryCount = 2;
    plugin.logger = { warn() {} };
    plugin.acme = {
      async order() {
        orderCount++;
        throw new NonRetryableException(`通配符域名已经包含了普通域名，请删除其中一个（${message}）`);
      },
    };
    await assert.rejects(plugin.orderWithRetry({}), (error: any) => {
      assert.equal(error instanceof NonRetryableException, true);
      assert.equal(error.message, `通配符域名已经包含了普通域名，请删除其中一个（${message}）`);
      return true;
    });
    assert.equal(orderCount, 1);
  });
});

describe("CertApplyPlugin custom 颁发机构", () => {
  function createCustomAcmeServiceGetter(customAcmeProviderService: any) {
    return {
      async get(name: string) {
        if (name === "customAcmeProviderService") {
          return customAcmeProviderService;
        }
        return {};
      },
    };
  }

  it("getAcmeClient 懒加载应用自定义ACME配置（directoryUrl、reverseProxy）", async () => {
    const plugin: any = new CertApplyPlugin();
    plugin.version = 2;
    plugin.sslProvider = "myca";
    plugin.email = "user@example.com";
    plugin.logger = { info() {}, warn() {}, error() {}, debug() {} };
    plugin.userContext = {};
    plugin.ctx = {
      serviceGetter: createCustomAcmeServiceGetter({
        async getBySslProvider(sslProvider: string) {
          assert.equal(sslProvider, "myca");
          return {
            sslProvider: "myca",
            title: "我的CA",
            directoryUrl: "https://myca.example.com/directory",
            reverseProxy: "myca-proxy.example.com",
            builtIn: false,
          };
        },
      }),
      user: { id: 1 },
      signal: undefined,
    };

    const client = await plugin.getAcmeClient();

    // 懒加载：首次调用构建 AcmeService 并应用颁发机构配置
    assert.equal(plugin.acme.options.directoryUrl, "https://myca.example.com/directory");
    // 自定义ACME配置了反向代理地址时优先使用
    assert.equal(plugin.acme.options.reverseProxy, "myca-proxy.example.com");
    // 第二次调用返回同一实例（懒加载缓存）
    assert.equal(await plugin.getAcmeClient(), client);
  });

  it("内置颁发机构懒加载时不传自定义 directoryUrl", async () => {
    const plugin: any = new CertApplyPlugin();
    plugin.version = 2;
    plugin.sslProvider = "letsencrypt";
    plugin.email = "user@example.com";
    plugin.logger = { info() {}, warn() {}, error() {}, debug() {} };
    plugin.userContext = {};
    plugin.ctx = {
      serviceGetter: createCustomAcmeServiceGetter({
        async getBySslProvider(sslProvider: string) {
          assert.equal(sslProvider, "letsencrypt");
          return {
            sslProvider: "letsencrypt",
            title: "Let's Encrypt",
            directoryUrl: "",
            builtIn: true,
          };
        },
      }),
      user: { id: 1 },
      signal: undefined,
    };

    await plugin.getAcmeClient();

    // 内置颁发机构走内置端点，不传自定义 directoryUrl
    assert.equal(plugin.acme.options.directoryUrl, undefined);
  });

  it("自定义ACME未配置时 getAcmeClient 给出明确报错", async () => {
    const plugin: any = new CertApplyPlugin();
    plugin.version = 2;
    plugin.sslProvider = "not-exist";
    plugin.logger = { info() {}, warn() {}, error() {}, debug() {} };
    plugin.ctx = {
      serviceGetter: createCustomAcmeServiceGetter({
        async getBySslProvider() {
          return undefined;
        },
      }),
      user: { id: 1 },
      signal: undefined,
    };

    await assert.rejects(() => plugin.getAcmeClient(), /未找到颁发机构【not-exist】的配置/);
  });

  it("onSslProviderList 返回系统配置的全部颁发机构（内置 + 自定义）", async () => {
    const plugin: any = new CertApplyPlugin();
    plugin.ctx = {
      serviceGetter: createCustomAcmeServiceGetter({
        async getAll() {
          return [
            { sslProvider: "letsencrypt", title: "Let's Encrypt", directoryUrl: "", builtIn: true },
            { sslProvider: "google", title: "Google", directoryUrl: "", builtIn: true },
            { sslProvider: "letsencrypt_staging", title: "Let's Encrypt测试环境", directoryUrl: "", builtIn: true },
            { sslProvider: "myca", title: "我的CA", directoryUrl: "https://myca.example.com/directory", builtIn: false },
            { sslProvider: "myca2", title: "二号CA", directoryUrl: "https://myca2.example.com/directory", builtIn: false },
          ];
        },
      }),
    };

    const options = await plugin.onSslProviderList();

    const values = options.map((item: any) => item.value);
    assert.ok(values.includes("letsencrypt"));
    assert.ok(values.includes("google"));
    assert.ok(values.includes("letsencrypt_staging"));
    assert.ok(values.includes("myca"));
    assert.ok(values.includes("myca2"));
    // 旧版 custom 入口已隐藏
    assert.equal(values.includes("custom"), false);
  });

  it("颁发机构为空时 getAcmeClient 给出明确提示", async () => {
    const plugin: any = new CertApplyPlugin();
    plugin.version = 2;
    plugin.sslProvider = null;
    plugin.logger = { info() {}, warn() {}, error() {}, debug() {} };
    plugin.ctx = {
      serviceGetter: createCustomAcmeServiceGetter({}),
      user: { id: 1 },
      signal: undefined,
    };

    await assert.rejects(() => plugin.getAcmeClient(), /请先选择证书颁发机构/);
  });

  it("自定义颁发机构申请时必须选择对应 ACME 账号", async () => {
    const plugin: any = new CertApplyPlugin();
    plugin.version = 2;
    plugin.sslProvider = "myca";
    plugin.challengeType = "dns-persist";
    plugin.email = "user@example.com";
    plugin.logger = { info() {}, warn() {}, error() {}, debug() {} };
    plugin.userContext = {};
    plugin.ctx = {
      serviceGetter: createCustomAcmeServiceGetter({
        async getBySslProvider() {
          return { sslProvider: "myca", title: "我的CA", directoryUrl: "https://myca.example.com/directory", builtIn: false };
        },
      }),
      user: { id: 1 },
      signal: undefined,
    };

    await assert.rejects(() => plugin.doCertApply(), /自定义ACME必须选择对应的ACME账号/);
  });
});

describe("CertApplyPlugin AWS ACM 与预验证", () => {
  const accountJson = (caType: string, directoryUrl: string) =>
    JSON.stringify({ accountKey: "account-key", accountUri: `${directoryUrl.replace(/\/directory$/, "")}/acct/1`, caType, email: "user@example.com", directoryUrl });
  const awsAccount = accountJson("awsacm", "https://acm-acme-enroll.us-east-1.api.aws/11111111-2222-3333-4444-555555555555/directory");
  const leAccount = accountJson("letsencrypt", "https://acme-v02.api.letsencrypt.org/directory");

  function createPlugin(opts: { sslProvider: string; accounts?: Record<number, string>; challengeType?: string; privateKeyType?: string; version?: number; acmeAccountAccessId?: number }) {
    const plugin: any = new CertApplyPlugin();
    const readAccessIds: number[] = [];
    const logs: string[] = [];
    Object.assign(plugin, {
      version: "version" in opts ? opts.version : 2,
      sslProvider: opts.sslProvider,
      email: "user@example.com",
      domains: ["example.com"],
      challengeType: opts.challengeType ?? "dns",
      dnsProviderType: "aliyun",
      dnsProviderAccess: 77,
      privateKeyType: opts.privateKeyType ?? "rsa_2048",
      certApplyRetryCount: 1,
      acmeAccountAccessId: opts.acmeAccountAccessId,
      logger: { info: (...a: any[]) => logs.push(a.join(" ")), warn: (...a: any[]) => logs.push(a.join(" ")), error() {}, debug() {} },
      userContext: {},
      getAccess: async (id: number) => {
        readAccessIds.push(id);
        if (opts.accounts?.[id]) return { account: opts.accounts[id] };
        throw new Error(`不应读取授权 ${id}`);
      },
      ctx: {
        serviceGetter: {
          get: async (name: string) =>
            name === "customAcmeProviderService" ? { getBySslProvider: async (id: string) => ({ sslProvider: id, title: id, directoryUrl: "", needEAB: id === "awsacm", builtIn: true }) } : {},
        },
        user: { id: 1 },
      },
    });
    return { plugin, readAccessIds, logs };
  }

  async function withOrderSpy(fn: (orders: any[]) => Promise<void>) {
    const orig = AcmeService.prototype.order;
    const orders: any[] = [];
    AcmeService.prototype.order = async function (options: any) {
      orders.push(options);
      throw new NonRetryableException("ORDER_CAPTURED");
    };
    try {
      await fn(orders);
    } finally {
      AcmeService.prototype.order = orig;
    }
  }

  it("未选账号（含旧版步骤）或颁发机构与账号不匹配时，在读取 DNS 授权与下单前不可重试失败", async () => {
    await withOrderSpy(async orders => {
      for (const version of [2, undefined]) {
        const { plugin, readAccessIds } = createPlugin({ sslProvider: "awsacm", version });
        await assert.rejects(() => plugin.doCertApply(), (e: any) => e instanceof NonRetryableException && /AWS ACM 的 ACME 账号/.test(e.message));
        assert.deepEqual(readAccessIds, []);
      }

      for (const [sslProvider, account] of [["awsacm", leAccount], ["letsencrypt", awsAccount]] as const) {
        const { plugin, readAccessIds } = createPlugin({ sslProvider, accounts: { 5: account }, acmeAccountAccessId: 5 });
        await assert.rejects(() => plugin.doCertApply(), (e: any) => e instanceof NonRetryableException && /不匹配/.test(e.message));
        assert.deepEqual(readAccessIds, [5]);
      }
      assert.equal(orders.length, 0);
    });
  });

  it("AWS ACM 无论保存何种验证方式都走预验证且不读 DNS 授权", async () => {
    await withOrderSpy(async orders => {
      for (const challengeType of ["dns", "auto", "http", "dns-persist"]) {
        const { plugin, readAccessIds, logs } = createPlugin({ sslProvider: "awsacm", accounts: { 5: awsAccount }, acmeAccountAccessId: 5, challengeType });
        plugin.domainsVerifyPlan = { "example.com": { type: "cname" } };
        await assert.rejects(() => plugin.doCertApply(), /ORDER_CAPTURED/);
        const last = orders[orders.length - 1];
        assert.equal(last.dnsProvider, null);
        assert.equal(last.domainsVerifyPlan, null);
        assert.deepEqual(readAccessIds, [5]);
        assert.ok(logs.some(line => line.includes("AWS ACM") && line.includes("预验证")));
      }
    });
  });

  it("私钥算法透传给端点不本地拦截；切换 AWS ACM 时隐藏验证配置，不改验证方式和加密算法", async () => {
    await withOrderSpy(async orders => {
      for (const privateKeyType of ["ec_384", "rsa_4096", "rsa_2048_pkcs1"]) {
        const { plugin } = createPlugin({ sslProvider: "awsacm", accounts: { 5: awsAccount }, acmeAccountAccessId: 5, privateKeyType });
        await assert.rejects(() => plugin.doCertApply(), /ORDER_CAPTURED/);
        assert.equal(orders[orders.length - 1].privateKeyType, privateKeyType);
      }
    });

    const config = new Function("ctx", (CertApplyPlugin as any).define.input.sslProvider.mergeScript)({});
    const form = { challengeType: "dns", privateKeyType: "rsa_4096", acmeAccountAccessId: 3 };
    config.component.on.selectedChange({ form, $event: { value: "awsacm" } });
    assert.deepEqual(form, { challengeType: "dns", privateKeyType: "rsa_4096", acmeAccountAccessId: null });
    const input = (CertApplyPlugin as any).define.input;
    for (const field of ["challengeType", "dnsProviderType", "dnsProviderAccess", "domainsVerifyPlan", "skipLocalVerify", "waitDnsDiffuseTime"]) {
      const script = new Function("ctx", input[field].mergeScript);
      const { show } = script({ compute: <T>(fn: T) => fn });
      const challengeType = field === "domainsVerifyPlan" ? "http" : "dns";
      assert.equal(show({ form: { sslProvider: "awsacm", challengeType } }), false, field);
      assert.equal(show({ form: { sslProvider: "letsencrypt", challengeType } }), true, field);
    }
  });

  it("预验证下单失败或取消时不触发订单级重试", async () => {
    const origOrder = AcmeService.prototype.order;
    const origGetClient = AcmeService.prototype.getAcmeClientByAccount;
    let orderCalls = 0;
    let thrown: any;
    AcmeService.prototype.order = async function (options: any) { orderCalls++; return origOrder.call(this, options); };
    AcmeService.prototype.getAcmeClientByAccount = async () => ({ createOrder: async () => { throw thrown; } }) as any;
    try {
      thrown = new Error("No valid domain validation for example.com");
      const { plugin: p1 } = createPlugin({ sslProvider: "awsacm", accounts: { 5: awsAccount }, acmeAccountAccessId: 5, privateKeyType: "ec_256" });
      await assert.rejects(() => p1.doCertApply(), (e: any) => e instanceof NonRetryableException && /example\.com/.test(e.message));
      assert.equal(orderCalls, 1);

      orderCalls = 0;
      thrown = new CancelError("用户取消");
      const { plugin: p2 } = createPlugin({ sslProvider: "awsacm", accounts: { 5: awsAccount }, acmeAccountAccessId: 5, privateKeyType: "ec_256" });
      await assert.rejects(() => p2.doCertApply(), { name: "CancelError" });
      assert.equal(orderCalls, 1);
    } finally {
      AcmeService.prototype.order = origOrder;
      AcmeService.prototype.getAcmeClientByAccount = origGetClient;
    }
  });
});
