import assert from "node:assert/strict";
import { QiniuClient } from "../../../plugin-lib/qiniu/lib/sdk.js";
import { QiniuDeployCertToCDN } from "./index.js";

describe("QiniuDeployCertToCDN", () => {
  it("uses Qiniu V2 auth and certId when updating HTTPS config", async () => {
    const calls: { url: string; method: string; body?: any }[] = [];
    const originalUploadCert = QiniuClient.prototype.uploadCert;
    const originalDoRequestV2 = QiniuClient.prototype.doRequestV2;
    const originalDoRequest = QiniuClient.prototype.doRequest;
    QiniuClient.prototype.uploadCert = async () => "new-cert-id";
    QiniuClient.prototype.doRequestV2 = async function (url: string, method: string, body?: any) {
      calls.push({ url, method, body });
      if (method === "get") {
        return {
          https: {
            certId: "old-cert-id",
            forceHttps: false,
            http2Enable: true,
            tlsVersions: ["TLSv1.2", "TLSv1.3"],
          },
        };
      }
      return { code: 200 };
    };
    QiniuClient.prototype.doRequest = async function () {
      throw new Error("CDN 域名配置不应再使用 QBox V1");
    };

    const plugin = new QiniuDeployCertToCDN();
    plugin.cert = { crt: "CERT", key: "KEY" } as any;
    plugin.domainName = "cdn.example.com";
    plugin.getAccess = async () => ({ accessKey: "ak", secretKey: "sk" }) as any;
    plugin.appendTimeSuffix = (name?: string) => name || "";
    plugin.logger = { info() {}, warn() {}, error() {} } as any;
    plugin.ctx = { http: {} } as any;

    try {
      await plugin.execute();
    } finally {
      QiniuClient.prototype.uploadCert = originalUploadCert;
      QiniuClient.prototype.doRequestV2 = originalDoRequestV2;
      QiniuClient.prototype.doRequest = originalDoRequest;
    }

    assert.deepEqual(
      calls.map(item => ({ url: item.url, method: item.method })),
      [
        { url: "https://api.qiniu.com/domain/cdn.example.com", method: "get" },
        { url: "https://api.qiniu.com/domain/cdn.example.com/httpsconf", method: "put" },
      ]
    );
    assert.deepEqual(calls[1].body, {
      certId: "new-cert-id",
      forceHttps: false,
      http2Enable: true,
      tlsVersions: ["TLSv1.2", "TLSv1.3"],
    });
  });
});
