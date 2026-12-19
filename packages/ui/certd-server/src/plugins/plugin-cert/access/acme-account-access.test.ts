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
  const awsDirectoryUrl = "https://acm-acme-enroll.us-east-1.api.aws/11111111-2222-3333-4444-555555555555/directory";

  function createServiceGetter() {
    return {
      async get(name: string) {
        if (name === "customAcmeProviderService") {
          return {
            async getAll() {
              return [
                { sslProvider: "letsencrypt", title: "Let's Encrypt", directoryUrl: "", needEAB: false, builtIn: true },
                { sslProvider: "google", title: "Google", directoryUrl: "", needEAB: true, builtIn: true },
                { sslProvider: "awsacm", title: "AWS ACM", directoryUrl: "", needEAB: true, builtIn: true },
                { sslProvider: "myca", title: "我的CA", directoryUrl: "https://myca.example.com/directory", needEAB: true, builtIn: false },
              ];
            },
            async getBySslProvider(sslProvider: string) {
              const all = await this.getAll();
              return all.find((item: any) => item.sslProvider === sslProvider);
            },
          };
        }
        return null;
      },
    };
  }

  async function loadAccessWithFakeAcmeService() {
    const created: any[] = [];
    class FakeAcmeService {
      opts: any;
      constructor(opts: any) {
        this.opts = opts;
        created.push(opts);
      }
      buildAccountKey(email: string) {
        return "acme.config." + email;
      }
      async getAcmeClient(email: string) {
        await this.opts.userContext.setObj(this.buildAccountKey(email), { key: "ACCOUNT_KEY_PEM" });
        return { getAccountUrl: () => "https://acm-acme-enroll.us-east-1.api.aws/11111111-2222-3333-4444-555555555555/acct/1" };
      }
    }
    const { AcmeAccountAccess } = await esmock("./acme-account-access.js", {
      "../plugin/cert-plugin/acme.js": { AcmeService: FakeAcmeService },
    });
    const access: any = new AcmeAccountAccess();
    access.caType = "awsacm";
    access.email = "user@example.com";
    access.eabKid = "aws-eab-kid";
    access.eabHmacKey = "AWS_SUPER_SECRET_HMAC";
    access.ctx = { serviceGetter: createServiceGetter(), logger: { info() {}, warn() {}, error() {} } };
    return { access, created };
  }

  it("onCaTypeList 对 awsacm 返回 needEAB 与 needDirectoryUrl，其他内置项不返回 needDirectoryUrl", async () => {
    const { AcmeAccountAccess } = await esmock("./acme-account-access.js", {
      "../plugin/cert-plugin/acme.js": { AcmeService: class {} },
    });
    const access: any = new AcmeAccountAccess();
    access.ctx = { serviceGetter: createServiceGetter() };

    const options = await access.onCaTypeList();

    const aws = options.find((item: any) => item.value === "awsacm");
    assert.equal(aws.needEAB, true);
    assert.equal(aws.needDirectoryUrl, true);
    for (const item of options.filter((option: any) => option.value !== "awsacm")) {
      assert.equal(item.needDirectoryUrl, undefined, `${item.value} 不应返回 needDirectoryUrl`);
    }
  });

  it("使用去空白后的端点 Directory URL 与 EAB 生成账号，账号JSON不含 HMAC Key", async function (this: any) {
    this.timeout(20000);
    const { access, created } = await loadAccessWithFakeAcmeService();
    access.directoryUrl = `  ${awsDirectoryUrl}\n`;

    const accountJson = await access.onGenerateAccount();

    const account = JSON.parse(accountJson);
    assert.equal(account.directoryUrl, awsDirectoryUrl);
    assert.equal(account.caType, "awsacm");
    assert.equal(account.accountUri, "https://acm-acme-enroll.us-east-1.api.aws/11111111-2222-3333-4444-555555555555/acct/1");
    assert.equal(account.eab.kid, "aws-eab-kid");
    assert.ok(!accountJson.includes("AWS_SUPER_SECRET_HMAC"), "账户JSON不得泄漏HMAC Key");
    assert.equal(created.length, 1);
    assert.equal(created[0].directoryUrl, awsDirectoryUrl);
    assert.equal(created[0].sslProvider, "awsacm");
  });

  it("未填写 Directory URL 时拒绝生成且不发起请求", async function (this: any) {
    this.timeout(20000);
    const { access, created } = await loadAccessWithFakeAcmeService();
    access.directoryUrl = "";

    await assert.rejects(() => access.onGenerateAccount(), /ACME 端点 Directory URL/);
    assert.equal(created.length, 0);
  });

  it("Directory URL 不是 AWS ACM 端点格式时拒绝生成且不发起请求", async function (this: any) {
    this.timeout(20000);
    const { access, created } = await loadAccessWithFakeAcmeService();
    access.directoryUrl = "https://acme.example.com/11111111-2222-3333-4444-555555555555/directory";

    await assert.rejects(() => access.onGenerateAccount(), /AWS ACM ACME 端点/);
    assert.equal(created.length, 0);
  });

  it("未填写 EAB 时拒绝生成", async function (this: any) {
    this.timeout(20000);
    const { access, created } = await loadAccessWithFakeAcmeService();
    access.directoryUrl = awsDirectoryUrl;
    access.eabHmacKey = "";

    await assert.rejects(() => access.onGenerateAccount(), /EAB/);
    assert.equal(created.length, 0);
  });
});
