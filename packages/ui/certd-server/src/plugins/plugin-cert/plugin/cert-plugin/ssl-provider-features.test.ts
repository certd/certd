import assert from "node:assert/strict";
import { getSslProviderFeature, getValidDirectoryUrl } from "./ssl-provider-features.js";

describe("ssl provider features", () => {
  const validUrl = "https://acm-acme-enroll.us-east-1.api.aws/11111111-2222-3333-4444-555555555555/directory";

  it("awsacm 带有 AWS ACM 特性", () => {
    const feature = getSslProviderFeature("awsacm");

    assert.ok(feature);
    assert.equal(feature.preValidated, true);
    assert.equal(feature.directoryUrlFromAccount, true);
    assert.deepEqual(feature.allowedPrivateKeyTypes, ["rsa_2048", "ec_384"]);
    assert.equal(feature.minOrderPollAttempts, 9);
    assert.deepEqual(feature.finalizeRateLimitRetry, { maxRetries: 3, delayMs: 6000, jitterMs: 3000 });
  });

  it("其他颁发机构标识取不到特性", () => {
    for (const sslProvider of ["letsencrypt", "letsencrypt_staging", "google", "zerossl", "sslcom", "litessl", "custom", "local-ca-2", "myca", "", undefined, null]) {
      assert.equal(getSslProviderFeature(sslProvider as any), undefined, `${sslProvider} 不应带有特性`);
    }
  });

  describe("AWS ACM Directory URL", () => {
    const feature = getSslProviderFeature("awsacm");

    it("接受合法的端点地址", () => {
      assert.equal(getValidDirectoryUrl(feature, validUrl), validUrl);
      assert.equal(
        getValidDirectoryUrl(feature, "https://acm-acme-enroll.ap-northeast-1.api.aws/ABCDEF01-2345-6789-abcd-ef0123456789/directory"),
        "https://acm-acme-enroll.ap-northeast-1.api.aws/ABCDEF01-2345-6789-abcd-ef0123456789/directory"
      );
    });

    it("忽略首尾空白并返回去空白后的地址", () => {
      assert.equal(getValidDirectoryUrl(feature, `  ${validUrl}\n`), validUrl);
    });

    it("拒绝非 AWS 主机名", () => {
      assert.equal(getValidDirectoryUrl(feature, "https://acme.example.com/11111111-2222-3333-4444-555555555555/directory"), undefined);
      assert.equal(getValidDirectoryUrl(feature, "https://acm-acme-enroll.us-east-1.api.aws.evil.com/11111111-2222-3333-4444-555555555555/directory"), undefined);
    });

    it("拒绝非 HTTPS", () => {
      assert.equal(getValidDirectoryUrl(feature, validUrl.replace("https://", "http://")), undefined);
    });

    it("拒绝路径不符的地址", () => {
      assert.equal(getValidDirectoryUrl(feature, "https://acm-acme-enroll.us-east-1.api.aws/11111111-2222-3333-4444-555555555555"), undefined);
      assert.equal(getValidDirectoryUrl(feature, "https://acm-acme-enroll.us-east-1.api.aws/11111111-2222-3333-4444-555555555555/directory/extra"), undefined);
      assert.equal(getValidDirectoryUrl(feature, "https://acm-acme-enroll.us-east-1.api.aws/directory"), undefined);
      assert.equal(getValidDirectoryUrl(feature, `${validUrl}?x=1`), undefined);
    });

    it("拒绝长度为 36 但不是 UUID 形式的端点标识", () => {
      const dashes = "-".repeat(36);
      assert.equal(getValidDirectoryUrl(feature, `https://acm-acme-enroll.us-east-1.api.aws/${dashes}/directory`), undefined);
      assert.equal(getValidDirectoryUrl(feature, "https://acm-acme-enroll.us-east-1.api.aws/1111111122223333444455555555555555-1/directory"), undefined);
      assert.equal(getValidDirectoryUrl(feature, "https://acm-acme-enroll.us-east-1.api.aws/gggggggg-2222-3333-4444-555555555555/directory"), undefined);
    });

    it("拒绝 region 段以连字符开头或结尾的地址", () => {
      assert.equal(getValidDirectoryUrl(feature, "https://acm-acme-enroll.-us-east-1.api.aws/11111111-2222-3333-4444-555555555555/directory"), undefined);
      assert.equal(getValidDirectoryUrl(feature, "https://acm-acme-enroll.us-east-1-.api.aws/11111111-2222-3333-4444-555555555555/directory"), undefined);
    });

    it("空地址视为无效", () => {
      assert.equal(getValidDirectoryUrl(feature, ""), undefined);
      assert.equal(getValidDirectoryUrl(feature, "   "), undefined);
      assert.equal(getValidDirectoryUrl(feature, undefined), undefined);
    });
  });
});
