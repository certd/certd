/// <reference types="mocha" />

import assert from "node:assert/strict";
import { CertReader } from "@certd/plugin-cert";
import { AliyunDeployCertToALB } from "./index.js";
import { AliyunSslClient } from "../../../plugin-lib/aliyun/lib/index.js";

describe("AliyunDeployCertToALB", () => {
  const logger = { info: () => undefined, error: () => undefined } as any;

  function createPlugin(casEndpoint: string, cert: any) {
    const plugin = new AliyunDeployCertToALB();
    (plugin as any).logger = logger;
    plugin.casEndpoint = casEndpoint;
    plugin.cert = cert;
    return plugin;
  }

  it("中国大陆证书接入点使用数字证书ID", async () => {
    const plugin = createPlugin("cas.aliyuncs.com", { certId: 646003, certIdentifier: "646003-cn-hangzhou", certName: "test" });

    const certId = await plugin.getAliyunCertId({} as any);

    assert.equal(certId, 646003);
  });

  it("国际站证书接入点使用带地域后缀的证书ID", async () => {
    const plugin = createPlugin("cas.ap-southeast-1.aliyuncs.com", { certId: 646003, certIdentifier: "646003-ap-southeast-1", certName: "test" });

    const certId = await plugin.getAliyunCertId({} as any);

    assert.equal(certId, "646003-ap-southeast-1");
  });

  it("国际站证书接入点直接传入数字证书ID时补全地域后缀", async () => {
    const plugin = createPlugin("cas.eu-central-1.aliyuncs.com", 646003);

    const certId = await plugin.getAliyunCertId({} as any);

    assert.equal(certId, "646003-eu-central-1");
  });

  it("国际站证书接入点上传证书后使用带地域后缀的证书ID", async () => {
    const plugin = createPlugin("cas.ap-southeast-1.aliyuncs.com", { crt: "crt", key: "key" });
    (plugin as any).buildCertName = () => "certd-test";
    const originalUpload = AliyunSslClient.prototype.uploadCertificate;
    const originalGetMainDomain = CertReader.getMainDomain;
    AliyunSslClient.prototype.uploadCertificate = async () => {
      return { certId: 646003, certIdentifier: "646003-ap-southeast-1", certName: "certd-test" };
    };
    CertReader.getMainDomain = () => "example.com";
    try {
      const certId = await plugin.getAliyunCertId({} as any);
      assert.equal(certId, "646003-ap-southeast-1");
    } finally {
      AliyunSslClient.prototype.uploadCertificate = originalUpload;
      CertReader.getMainDomain = originalGetMainDomain;
    }
  });
});
