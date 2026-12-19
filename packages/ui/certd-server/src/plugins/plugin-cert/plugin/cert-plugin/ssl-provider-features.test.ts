import assert from "node:assert/strict";
import { getSslProviderFeature, getValidDirectoryUrl } from "./ssl-provider-features.js";

describe("ssl provider features", () => {
  const validUrl = "https://acm-acme-enroll.us-east-1.api.aws/11111111-2222-3333-4444-555555555555/directory";

  it("仅 awsacm 带有特性，其他颁发机构返回 undefined", () => {
    const feature = getSslProviderFeature("awsacm");
    assert.ok(feature?.preValidated && feature.directoryUrlFromAccount);
    for (const provider of ["letsencrypt", "google", "custom", "local-ca-2", "", undefined, null]) {
      assert.equal(getSslProviderFeature(provider as any), undefined);
    }
  });

  it("校验 AWS ACM Directory URL 白名单并去除首尾空白", () => {
    const feature = getSslProviderFeature("awsacm")!;
    assert.equal(getValidDirectoryUrl(feature, `  ${validUrl}\n`), validUrl);
    assert.equal(
      getValidDirectoryUrl(feature, "https://acm-acme-enroll.ap-northeast-1.api.aws/ABCDEF01-2345-6789-abcd-ef0123456789/directory"),
      "https://acm-acme-enroll.ap-northeast-1.api.aws/ABCDEF01-2345-6789-abcd-ef0123456789/directory"
    );
    const invalidUrls = [
      "",
      "   ",
      undefined,
      "https://acme.example.com/11111111-2222-3333-4444-555555555555/directory",
      "https://acm-acme-enroll.us-east-1.api.aws.evil.com/11111111-2222-3333-4444-555555555555/directory",
      validUrl.replace("https://", "http://"),
      "https://acm-acme-enroll.us-east-1.api.aws/11111111-2222-3333-4444-555555555555",
      `${validUrl}/extra`,
      `${validUrl}?x=1`,
      `https://acm-acme-enroll.us-east-1.api.aws/${"-".repeat(36)}/directory`,
      "https://acm-acme-enroll.us-east-1.api.aws/gggggggg-2222-3333-4444-555555555555/directory",
      "https://acm-acme-enroll.-us-east-1.api.aws/11111111-2222-3333-4444-555555555555/directory",
      "https://acm-acme-enroll.us-east-1-.api.aws/11111111-2222-3333-4444-555555555555/directory",
    ];
    for (const url of invalidUrls) {
      assert.equal(getValidDirectoryUrl(feature, url), undefined, `应拒绝 ${url}`);
    }
  });
});
