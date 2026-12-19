import assert from "assert";
import { logger } from "@certd/basic";
import { AWS_ACM_BUILTIN_PROVIDER } from "@certd/lib-server";
import { AwsAcmBuiltinProviderFix } from "./aws-acm-builtin-provider-fix.js";

describe("AwsAcmBuiltinProviderFix", () => {
  function createFix(providers: any[] | undefined) {
    const fix = new AwsAcmBuiltinProviderFix();
    let saved: any = null;
    fix.sysSettingsService = {
      async getPrivateSettings() {
        return {
          jwtKey: "keep-me",
          customAcmeProviders: providers,
        };
      },
      async savePrivateSettings(setting: any) {
        saved = setting;
      },
    } as any;
    return { fix, getSaved: () => saved };
  }

  function captureWarnings() {
    const warnings: string[] = [];
    const originalWarn = logger.warn;
    logger.warn = (...args: any[]) => {
      warnings.push(args.map(item => String(item)).join(" "));
    };
    return {
      warnings,
      restore() {
        logger.warn = originalWarn;
      },
    };
  }

  it("列表缺少 awsacm 时插入到 letsencrypt_staging 之前，其他条目原样保留", async () => {
    const letsencrypt = { sslProvider: "letsencrypt", title: "Let's Encrypt", directoryUrl: "", builtIn: true, reverseProxy: "le-proxy.example.com" };
    const myca = { sslProvider: "myca", title: "我的CA", directoryUrl: "https://myca.example.com/directory", builtIn: false, enabled: false };
    const staging = { sslProvider: "letsencrypt_staging", title: "Let's Encrypt测试环境", directoryUrl: "", builtIn: true };
    const { fix, getSaved } = createFix([{ ...letsencrypt }, { ...myca }, { ...staging }]);

    const ret = await fix.init();

    assert.equal(ret, true);
    const saved = getSaved();
    assert.equal(saved.jwtKey, "keep-me");
    assert.deepEqual(saved.customAcmeProviders, [letsencrypt, myca, { ...AWS_ACM_BUILTIN_PROVIDER }, staging]);
  });

  it("列表没有 letsencrypt_staging 时追加到末尾", async () => {
    const letsencrypt = { sslProvider: "letsencrypt", title: "Let's Encrypt", directoryUrl: "", builtIn: true };
    const { fix, getSaved } = createFix([{ ...letsencrypt }]);

    await fix.init();

    assert.deepEqual(getSaved().customAcmeProviders, [letsencrypt, { ...AWS_ACM_BUILTIN_PROVIDER }]);
  });

  it("已有内置 awsacm 时不保存", async () => {
    const { fix, getSaved } = createFix([
      { sslProvider: "letsencrypt", title: "Let's Encrypt", directoryUrl: "", builtIn: true },
      { sslProvider: "awsacm", title: "AWS ACM", directoryUrl: "", needEAB: true, builtIn: true, reverseProxy: "aws-proxy.example.com" },
    ]);

    const ret = await fix.init();

    assert.equal(ret, true);
    assert.equal(getSaved(), null);
  });

  it("已有非内置 awsacm 时替换为内置条目，只保留标题、反向代理与启用状态，并记录不含地址的警告", async () => {
    const secretDirectoryUrl = "https://acme.example.com/11111111-2222-3333-4444-555555555555/directory?token=FAKE_SECRET_TOKEN";
    const { fix, getSaved } = createFix([
      { sslProvider: "letsencrypt", title: "Let's Encrypt", directoryUrl: "", builtIn: true },
      {
        sslProvider: "awsacm",
        title: "我的 AWS",
        directoryUrl: secretDirectoryUrl,
        needEAB: false,
        builtIn: false,
        reverseProxy: "aws-proxy.example.com",
        enabled: false,
        strictResourceOrigin: false,
        allowPrivateNetworks: true,
        maxRedirects: 5,
        extraHeaders: { "x-token": "FAKE_SECRET_TOKEN" },
      },
      { sslProvider: "letsencrypt_staging", title: "Let's Encrypt测试环境", directoryUrl: "", builtIn: true },
    ]);
    const captured = captureWarnings();

    let ret: boolean;
    try {
      ret = await fix.init();
    } finally {
      captured.restore();
    }

    assert.equal(ret, true);
    const providers = getSaved().customAcmeProviders;
    assert.equal(providers.length, 3);
    assert.deepEqual(
      providers.map((item: any) => item.sslProvider),
      ["letsencrypt", "awsacm", "letsencrypt_staging"]
    );
    assert.deepEqual(providers[1], {
      ...AWS_ACM_BUILTIN_PROVIDER,
      title: "我的 AWS",
      reverseProxy: "aws-proxy.example.com",
      enabled: false,
    });
    assert.equal(captured.warnings.length, 1);
    assert.match(captured.warnings[0], /awsacm/);
    assert.ok(!captured.warnings[0].includes(secretDirectoryUrl), "警告日志不得包含原 Directory URL");
    assert.ok(!captured.warnings[0].includes("FAKE_SECRET_TOKEN"), "警告日志不得包含地址中的密钥");
  });

  it("颁发机构列表为空时补入内置 awsacm", async () => {
    const { fix, getSaved } = createFix(undefined);

    await fix.init();

    assert.deepEqual(getSaved().customAcmeProviders, [{ ...AWS_ACM_BUILTIN_PROVIDER }]);
  });
});
