import assert from "assert";
import { utils } from "@certd/basic";
import { NonRetryableException } from "@certd/lib-server";
import { CertApplyPlugin } from "./apply.js";
import { AcmeService } from "./acme.js";
import { AuthorizationNotValidError, CancelError } from "@certd/acme-client";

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

const AWS_DIRECTORY_URL = "https://acm-acme-enroll.us-east-1.api.aws/11111111-2222-3333-4444-555555555555/directory";

function createAwsAccountJson(overrides: any = {}) {
  return JSON.stringify({
    accountKey: "account-key",
    accountUri: "https://acm-acme-enroll.us-east-1.api.aws/11111111-2222-3333-4444-555555555555/acct/1",
    caType: "awsacm",
    email: "user@example.com",
    directoryUrl: AWS_DIRECTORY_URL,
    ...overrides,
  });
}

function createLetsEncryptAccountJson() {
  return JSON.stringify({
    accountKey: "account-key",
    accountUri: "https://acme-v02.api.letsencrypt.org/acme/acct/1",
    caType: "letsencrypt",
    email: "user@example.com",
    directoryUrl: "https://acme-v02.api.letsencrypt.org/directory",
  });
}

/**
 * 构造一个走真实 doCertApply 的证书申请插件：颁发机构配置、ACME账号授权与 DNS 授权均为假实现，
 * 记录读取过的授权 id；AcmeService.order 由调用方打桩
 */
function createApplyPlugin(opts: { sslProvider: string; accounts?: Record<number, string>; version?: number }) {
  const plugin: any = new CertApplyPlugin();
  plugin.version = opts.version ?? 2;
  plugin.sslProvider = opts.sslProvider;
  plugin.email = "user@example.com";
  plugin.domains = ["example.com"];
  plugin.challengeType = "dns";
  plugin.dnsProviderType = "aliyun";
  plugin.dnsProviderAccess = 77;
  plugin.privateKeyType = "rsa_2048";
  plugin.certApplyRetryCount = 1;
  plugin.logger = { info() {}, warn() {}, error() {}, debug() {} };
  plugin.userContext = {};
  const readAccessIds: number[] = [];
  plugin.getAccess = async (id: number) => {
    readAccessIds.push(id);
    const account = opts.accounts?.[id];
    if (account) {
      return { account };
    }
    throw new Error(`不应读取授权 ${id}`);
  };
  plugin.ctx = {
    serviceGetter: {
      async get(name: string) {
        if (name === "customAcmeProviderService") {
          return {
            async getBySslProvider(sslProvider: string) {
              return { sslProvider, title: sslProvider, directoryUrl: "", needEAB: sslProvider === "awsacm", builtIn: true };
            },
          };
        }
        return {};
      },
    },
    user: { id: 1 },
    signal: undefined,
  };
  return { plugin, readAccessIds };
}

const ORDER_CAPTURED = "ORDER_CAPTURED";

/**
 * 记录 AcmeService.order 收到的参数，随后以不可重试的哨兵错误结束申请（避免触发订单级重试与证书解析）
 */
async function withOrderSpy(fn: (orders: any[]) => Promise<void>) {
  const original = AcmeService.prototype.order;
  const orders: any[] = [];
  AcmeService.prototype.order = async function (options: any) {
    orders.push(options);
    throw new NonRetryableException(ORDER_CAPTURED);
  };
  try {
    await fn(orders);
  } finally {
    AcmeService.prototype.order = original;
  }
}

describe("CertApplyPlugin AWS ACM 必须使用 ACME 账号", () => {
  it("未选择账号时失败且不下单", async () => {
    await withOrderSpy(async orders => {
      const { plugin, readAccessIds } = createApplyPlugin({ sslProvider: "awsacm" });

      await assert.rejects(() => plugin.doCertApply(), /AWS ACM 的 ACME 账号/);
      assert.equal(orders.length, 0);
      assert.deepEqual(readAccessIds, []);
    });
  });

  it("旧版步骤（version 不为 2）未选择账号时同样失败", async () => {
    await withOrderSpy(async orders => {
      const { plugin, readAccessIds } = createApplyPlugin({ sslProvider: "awsacm", version: 1 });
      plugin.version = undefined;

      await assert.rejects(() => plugin.doCertApply(), /AWS ACM 的 ACME 账号/);
      assert.equal(orders.length, 0);
      assert.deepEqual(readAccessIds, []);
    });
  });

  it("AWS ACM 任务搭配 Let's Encrypt 账号时，在读取 DNS 授权与下单之前失败且不可重试", async () => {
    await withOrderSpy(async orders => {
      const { plugin, readAccessIds } = createApplyPlugin({ sslProvider: "awsacm", accounts: { 5: createLetsEncryptAccountJson() } });
      plugin.acmeAccountAccessId = 5;

      await assert.rejects(
        () => plugin.doCertApply(),
        (error: any) => {
          assert.equal(error instanceof NonRetryableException, true);
          assert.match(error.message, /不匹配/);
          return true;
        }
      );
      assert.equal(orders.length, 0);
      assert.deepEqual(readAccessIds, [5]);
    });
  });

  it("Let's Encrypt 任务搭配 AWS ACM 账号时，在读取 DNS 授权与下单之前失败且不可重试", async () => {
    await withOrderSpy(async orders => {
      const { plugin, readAccessIds } = createApplyPlugin({ sslProvider: "letsencrypt", accounts: { 6: createAwsAccountJson() } });
      plugin.acmeAccountAccessId = 6;

      await assert.rejects(
        () => plugin.doCertApply(),
        (error: any) => {
          assert.equal(error instanceof NonRetryableException, true);
          assert.match(error.message, /不匹配/);
          return true;
        }
      );
      assert.equal(orders.length, 0);
      assert.deepEqual(readAccessIds, [6]);
    });
  });
});

function captureLogs(plugin: any) {
  const logs: string[] = [];
  plugin.logger = {
    info: (...args: any[]) => logs.push(args.join(" ")),
    warn: (...args: any[]) => logs.push(args.join(" ")),
    error() {},
    debug() {},
  };
  return logs;
}

function createAwsApplyPlugin(overrides: { challengeType?: string; privateKeyType?: string } = {}) {
  const created = createApplyPlugin({ sslProvider: "awsacm", accounts: { 5: createAwsAccountJson() } });
  created.plugin.acmeAccountAccessId = 5;
  if (overrides.challengeType !== undefined) {
    created.plugin.challengeType = overrides.challengeType;
  }
  if (overrides.privateKeyType !== undefined) {
    created.plugin.privateKeyType = overrides.privateKeyType;
  }
  return created;
}

function assertNonRetryableMatch(pattern: RegExp) {
  return (error: any) => {
    assert.equal(error instanceof NonRetryableException, true, `应为 NonRetryableException：${error?.message}`);
    assert.match(error.message, pattern);
    return true;
  };
}

describe("CertApplyPlugin 预验证与颁发机构的配对", () => {
  for (const challengeType of ["dns", "cname", "auto", "pre-validated"]) {
    it(`AWS ACM 任务保存的验证方式为 ${challengeType} 时按预验证下单，不读取任务上残留的 DNS 授权`, async () => {
      await withOrderSpy(async orders => {
        const { plugin, readAccessIds } = createAwsApplyPlugin({ challengeType });
        plugin.domainsVerifyPlan = { "example.com": { type: "cname" } };
        const logs = captureLogs(plugin);

        await assert.rejects(() => plugin.doCertApply(), new RegExp(ORDER_CAPTURED));

        assert.equal(orders.length, 1);
        assert.equal(orders[0].preValidated, true);
        assert.equal(orders[0].dnsProvider, null);
        assert.equal(orders[0].domainsVerifyPlan, null);
        assert.deepEqual(readAccessIds, [5]);
        assert.ok(
          logs.some(line => line.includes("AWS ACM") && line.includes("预验证")),
          logs.join("\n")
        );
      });
    });
  }

  it("预验证搭配 Let's Encrypt 时在下单前失败且不可重试", async () => {
    await withOrderSpy(async orders => {
      const { plugin, readAccessIds } = createApplyPlugin({ sslProvider: "letsencrypt" });
      plugin.challengeType = "pre-validated";

      await assert.rejects(() => plugin.doCertApply(), assertNonRetryableMatch(/预验证仅适用于 AWS ACM/));
      assert.equal(orders.length, 0);
      assert.deepEqual(readAccessIds, []);
    });
  });

  it("非 AWS ACM 的 DNS 验证不传预验证选项", async () => {
    await withOrderSpy(async orders => {
      const { plugin, readAccessIds } = createApplyPlugin({ sslProvider: "letsencrypt", accounts: { 7: createLetsEncryptAccountJson() } });
      plugin.acmeAccountAccessId = 7;
      const readAccount = plugin.getAccess;
      plugin.getAccess = async (id: number) => {
        if (id === 77) {
          readAccessIds.push(id);
          return {};
        }
        return await readAccount(id);
      };
      plugin.createDnsProvider = async () => ({ fake: true });

      await assert.rejects(() => plugin.doCertApply(), new RegExp(ORDER_CAPTURED));

      assert.equal(orders.length, 1);
      assert.notEqual(orders[0].preValidated, true);
      assert.deepEqual(orders[0].dnsProvider, { fake: true });
      assert.deepEqual(readAccessIds, [7, 77]);
    });
  });
});

describe("CertApplyPlugin AWS ACM 私钥算法以 ACME 端点为准", () => {
  for (const privateKeyType of ["rsa_2048", "ec_384", "ec_256", "rsa_4096", "rsa_2048_pkcs1"]) {
    it(`选择 ${privateKeyType} 时不在下单前拦截，按该算法下单`, async () => {
      await withOrderSpy(async orders => {
        const { plugin } = createAwsApplyPlugin({ privateKeyType });

        await assert.rejects(() => plugin.doCertApply(), new RegExp(ORDER_CAPTURED));

        assert.equal(orders.length, 1);
        assert.equal(orders[0].privateKeyType, privateKeyType);
      });
    });
  }

  it("表单切换到 AWS ACM 时只把验证方式设为预验证并清空账号，不改动已选的加密算法", () => {
    const input = (CertApplyPlugin as any).define.input.sslProvider;
    const config = new Function("ctx", input.mergeScript)({});
    const form = { challengeType: "dns", privateKeyType: "rsa_4096", acmeAccountAccessId: 3 };

    config.component.on.selectedChange({ form, $event: { value: "awsacm" } });

    assert.deepEqual(form, { challengeType: "pre-validated", privateKeyType: "rsa_4096", acmeAccountAccessId: null });
  });
});

describe("CertApplyPlugin 预验证失败不重新下单", () => {
  /**
   * 走真实的 AcmeService.order，只替换 ACME 客户端：auto 按 autoImpl 失败；统计 order 被调用的次数
   */
  async function withFakeAcmeClient(autoImpl: () => Promise<any>, fn: (counter: { orders: number }) => Promise<void>) {
    const originalOrder = AcmeService.prototype.order;
    const originalGetClient = AcmeService.prototype.getAcmeClientByAccount;
    const counter = { orders: 0 };
    AcmeService.prototype.order = async function (options: any) {
      counter.orders++;
      return await originalOrder.call(this, options);
    };
    AcmeService.prototype.getAcmeClientByAccount = async function () {
      return { auto: autoImpl } as any;
    };
    try {
      await fn(counter);
    } finally {
      AcmeService.prototype.order = originalOrder;
      AcmeService.prototype.getAcmeClientByAccount = originalGetClient;
    }
  }

  it("预验证申请失败且「证书申请失败重试次数」为 1 时只下单一次", async () => {
    await withFakeAcmeClient(
      async () => {
        throw new AuthorizationNotValidError(["example.com"]);
      },
      async counter => {
        const { plugin } = createAwsApplyPlugin();

        await assert.rejects(() => plugin.doCertApply(), assertNonRetryableMatch(/example\.com/));
        assert.equal(counter.orders, 1);
      }
    );
  });

  it("用户取消时以取消结束", async () => {
    await withFakeAcmeClient(
      async () => {
        throw new CancelError("用户取消");
      },
      async counter => {
        const { plugin } = createAwsApplyPlugin();

        await assert.rejects(
          () => plugin.doCertApply(),
          (error: any) => {
            assert.equal(error.name, "CancelError");
            return true;
          }
        );
        assert.equal(counter.orders, 1);
      }
    );
  });
});

describe("CertApplyPlugin 预验证引导说明", () => {
  it("中英文说明都要求等待域名验证状态变为 VALID，并列出验证范围的三种类型", () => {
    const define = (CertApplyPlugin as any).define;
    const zh = define.input.challengeType.helper;
    const en = define.i18n["en-US"].input.challengeType.helper;
    assert.ok(zh.includes("VALID"), zh);
    assert.ok(zh.includes("精确域名、子域名、泛域名"), zh);
    assert.ok(en.includes("VALID"), en);
    assert.ok(en.includes("exact domain, subdomains, or wildcard"), en);
  });
});
