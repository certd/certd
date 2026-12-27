import assert from "node:assert/strict";
import esmock from "esmock";

declare const describe: any;
declare const it: any;

describe("acmeAccount 账户JSON不暴露EAB HMAC Key", () => {
  it("普通用户路径不能为本地CA自助生成ACME账户", async function (this: any) {
    const { AcmeAccountAccess } = await esmock("./acme-account-access.js", {
      "../plugin/cert-plugin/acme.js": { AcmeService: class {} },
    });
    const access: any = new AcmeAccountAccess();
    access.caType = "local-ca-2";
    access.email = "user@example.com";
    access.ctx = { serviceGetter: { get: async () => null }, logger: { info() {}, warn() {}, error() {} } };
    await assert.rejects(() => access.onGenerateAccount(), /管理员|自助生成/);
  });

  it("onGenerateAccount返回的account.eab仅含KID与使用时间，不含hmacKey", async function (this: any) {
    this.timeout(20000);
    class FakeAcmeService {
      opts: any;
      constructor(opts: any) {
        this.opts = opts;
      }
      buildAccountKey(email: string) {
        return "acme.config." + email;
      }
      async getAcmeClient(email: string) {
        await this.opts.userContext.setObj(this.buildAccountKey(email), { key: "ACCOUNT_KEY_PEM" });
        return { getAccountUrl: () => "https://ca.example.com/api/acme/2/account/acc1" };
      }
    }
    const { AcmeAccountAccess } = await esmock("./acme-account-access.js", {
      "../plugin/cert-plugin/acme.js": { AcmeService: FakeAcmeService },
    });
    const access: any = new AcmeAccountAccess();
    access.caType = "local-ca-2";
    access.email = "user@example.com";
    access.eabKid = "eab-kid-1";
    access.eabHmacKey = "SUPER_SECRET_HMAC";
    access.ctx = {
      allowLocalCaAccountGeneration: true,
      serviceGetter: {
        async get(name: string) {
          if (name === "customAcmeProviderService") {
            return { getBySslProvider: async () => ({ builtIn: false, needEAB: true, directoryUrl: "https://ca.example.com/api/acme/2/directory" }) };
          }
          if (name === "localCaGetter") {
            return { getCa: async () => ({ localAcmeToken: "tok" }) };
          }
          return null;
        },
      },
      logger: { info() {}, warn() {}, error() {} },
    };
    const accountJson = await access.onGenerateAccount();
    const account = JSON.parse(accountJson);
    assert.equal(account.eab.kid, "eab-kid-1");
    assert.ok(account.eab.usedAt > 0);
    assert.equal(account.eab.hmacKey, undefined, "account.eab不得包含hmacKey");
    assert.ok(!accountJson.includes("SUPER_SECRET_HMAC"), "账户JSON不得泄漏HMAC Key");
  });
});

describe("acmeAccount AWS ACM", () => {
  const awsUrl = "https://acm-acme-enroll.us-east-1.api.aws/11111111-2222-3333-4444-555555555555/directory";
  const providers = [
    { sslProvider: "letsencrypt", title: "Let's Encrypt", directoryUrl: "", needEAB: false, builtIn: true },
    { sslProvider: "awsacm", title: "AWS ACM", directoryUrl: "", needEAB: true, builtIn: true },
    { sslProvider: "myca", title: "我的CA", directoryUrl: "https://myca.example.com/directory", needEAB: true, builtIn: false },
  ];
  const serviceGetter = {
    async get(name: string) {
      if (name !== "customAcmeProviderService") return null;
      return {
        getAll: async () => providers,
        getBySslProvider: async (id: string) => providers.find(item => item.sslProvider === id),
      };
    },
  };

  let created: any[] = [];
  let MockedAccess: any;
  async function newAccess(overrides: Record<string, any> = {}) {
    if (!MockedAccess) {
      class FakeAcmeService {
        opts: any;
        constructor(opts: any) { this.opts = opts; created.push(opts); }
        buildAccountKey(email: string) { return `acme.config.${email}`; }
        async getAcmeClient(email: string) {
          await this.opts.userContext.setObj(this.buildAccountKey(email), { key: "ACCOUNT_KEY_PEM" });
          return { getAccountUrl: () => `${awsUrl.replace(/\/directory$/, "")}/acct/1` };
        }
      }
      ({ AcmeAccountAccess: MockedAccess } = await esmock("./acme-account-access.js", { "../plugin/cert-plugin/acme.js": { AcmeService: FakeAcmeService } }));
    }
    created = [];
    const access: any = new MockedAccess();
    Object.assign(access, {
      caType: "awsacm",
      email: "user@example.com",
      eabKid: "aws-eab-kid",
      eabHmacKey: "AWS_SUPER_SECRET_HMAC",
      directoryUrl: awsUrl,
      ctx: { serviceGetter, logger: { info() {}, warn() {}, error() {} } },
      ...overrides,
    });
    return access;
  }

  it("onCaTypeList 仅对 awsacm 返回 needDirectoryUrl", async () => {
    const options = await (await newAccess()).onCaTypeList();
    assert.equal(options.find((i: any) => i.value === "awsacm").needDirectoryUrl, true);
    assert.equal(options.find((i: any) => i.value === "awsacm").needEAB, true);
    assert.ok(options.filter((i: any) => i.value !== "awsacm").every((i: any) => i.needDirectoryUrl === undefined));
  });

  it("使用去空白后的 Directory URL 与 EAB 生成账号且不泄漏 HMAC Key", async () => {
    const accountJson = await (await newAccess({ directoryUrl: `  ${awsUrl}\n` })).onGenerateAccount();
    const account = JSON.parse(accountJson);
    assert.equal(account.directoryUrl, awsUrl);
    assert.equal(account.caType, "awsacm");
    assert.equal(account.eab.kid, "aws-eab-kid");
    assert.ok(!accountJson.includes("AWS_SUPER_SECRET_HMAC"));
    assert.equal(created.length, 1);
    assert.equal(created[0].directoryUrl, awsUrl);
  });

  it("缺少或非法 Directory URL、缺少 EAB 时均拒绝生成且不发起请求", async () => {
    for (const [overrides, pattern] of [
      [{ directoryUrl: "" }, /ACME 端点 Directory URL/],
      [{ directoryUrl: "https://acme.example.com/11111111-2222-3333-4444-555555555555/directory" }, /AWS ACM ACME 端点/],
      [{ eabHmacKey: "" }, /EAB/],
    ] as const) {
      await assert.rejects(() => newAccess(overrides).then(a => a.onGenerateAccount()), pattern);
      assert.equal(created.length, 0);
    }
  });
});
