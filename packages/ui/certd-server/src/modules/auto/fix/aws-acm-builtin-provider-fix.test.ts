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
        return { jwtKey: "keep-me", customAcmeProviders: providers };
      },
      async savePrivateSettings(setting: any) {
        saved = setting;
      },
    } as any;
    return { fix, getSaved: () => saved };
  }

  it("缺少 awsacm 时插入 letsencrypt_staging 之前，无 staging 或列表为空时追加", async () => {
    const le = { sslProvider: "letsencrypt", title: "Let's Encrypt", directoryUrl: "", builtIn: true, reverseProxy: "le-proxy.example.com" };
    const myca = { sslProvider: "myca", title: "我的CA", directoryUrl: "https://myca.example.com/directory", builtIn: false, enabled: false };
    const staging = { sslProvider: "letsencrypt_staging", title: "Let's Encrypt测试环境", directoryUrl: "", builtIn: true };

    const withStaging = createFix([{ ...le }, { ...myca }, { ...staging }]);
    assert.equal(await withStaging.fix.init(), true);
    assert.equal(withStaging.getSaved().jwtKey, "keep-me");
    assert.deepEqual(withStaging.getSaved().customAcmeProviders, [le, myca, { ...AWS_ACM_BUILTIN_PROVIDER }, staging]);

    const withoutStaging = createFix([{ ...le }]);
    await withoutStaging.fix.init();
    assert.deepEqual(withoutStaging.getSaved().customAcmeProviders, [le, { ...AWS_ACM_BUILTIN_PROVIDER }]);

    const empty = createFix(undefined);
    await empty.fix.init();
    assert.deepEqual(empty.getSaved().customAcmeProviders, [{ ...AWS_ACM_BUILTIN_PROVIDER }]);
  });

  it("已有内置 awsacm 时不保存；已有非内置 awsacm 时原位转为内置且日志不泄漏原地址", async () => {
    const existingBuiltIn = createFix([{ ...AWS_ACM_BUILTIN_PROVIDER, reverseProxy: "aws-proxy.example.com" }]);
    assert.equal(await existingBuiltIn.fix.init(), true);
    assert.equal(existingBuiltIn.getSaved(), null);

    const secretUrl = "https://acme.example.com/11111111-2222-3333-4444-555555555555/directory?token=SECRET";
    const { fix, getSaved } = createFix([
      { sslProvider: "letsencrypt", title: "Let's Encrypt", directoryUrl: "", builtIn: true },
      { sslProvider: "awsacm", title: "我的 AWS", directoryUrl: secretUrl, needEAB: false, builtIn: false, reverseProxy: "aws-proxy.example.com", enabled: false, strictResourceOrigin: false, allowPrivateNetworks: true, maxRedirects: 5 },
      { sslProvider: "letsencrypt_staging", title: "Let's Encrypt测试环境", directoryUrl: "", builtIn: true },
    ]);
    const warnings: string[] = [];
    const origWarn = logger.warn;
    logger.warn = (...args: any[]) => warnings.push(args.map(String).join(" "));
    try {
      assert.equal(await fix.init(), true);
    } finally {
      logger.warn = origWarn;
    }

    const providers = getSaved().customAcmeProviders;
    assert.deepEqual(providers.map((item: any) => item.sslProvider), ["letsencrypt", "awsacm", "letsencrypt_staging"]);
    assert.deepEqual(providers[1], { ...AWS_ACM_BUILTIN_PROVIDER, title: "我的 AWS", reverseProxy: "aws-proxy.example.com", enabled: false });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /awsacm/);
    assert.ok(!warnings[0].includes(secretUrl) && !warnings[0].includes("SECRET"));
  });
});
