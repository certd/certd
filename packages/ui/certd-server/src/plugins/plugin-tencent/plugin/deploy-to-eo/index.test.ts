import assert from "node:assert/strict";
import { DeployCertToTencentEO } from "./index.js";

describe("DeployCertToTencentEO", () => {
  it("configures SSL managed certificates with the latest ModifyHostsCertificate params", async () => {
    const calls: any[] = [];
    let clientConfig: any;
    class TeoClient {
      constructor(config: any) {
        clientConfig = config;
      }
      async ModifyHostsCertificate(params: any) {
        calls.push(params);
        return { RequestId: "request-id" };
      }
    }

    const plugin = new DeployCertToTencentEO();
    plugin.accessId = "access-1";
    plugin.zoneId = "zone-123";
    plugin.domainNames = ["abc.test.com", "www.test.com"] as any;
    plugin.cert = "cert-id";
    plugin.Client = TeoClient;
    plugin.logger = { info() {}, warn() {}, error() {} } as any;
    plugin.getAccess = async () => ({ secretId: "id", secretKey: "key", intlDomain: () => "" }) as any;

    await plugin.execute();

    assert.equal(clientConfig.credential.secretId, "id");
    assert.equal(clientConfig.profile.httpProfile.endpoint, "teo.tencentcloudapi.com");
    assert.deepEqual(calls, [
      {
        ZoneId: "zone-123",
        Hosts: ["abc.test.com", "www.test.com"],
        Mode: "sslcert",
        ServerCertInfo: [{ CertId: "cert-id" }],
      },
    ]);
  });

  it("normalizes a single host string into an array", async () => {
    const calls: any[] = [];
    class TeoClient {
      async ModifyHostsCertificate(params: any) {
        calls.push(params);
        return { RequestId: "request-id" };
      }
    }

    const plugin = new DeployCertToTencentEO();
    plugin.accessId = "access-1";
    plugin.zoneId = "zone-123";
    plugin.domainNames = "abc.test.com" as any;
    plugin.cert = "cert-id";
    plugin.Client = TeoClient;
    plugin.logger = { info() {}, warn() {}, error() {} } as any;
    plugin.getAccess = async () => ({ secretId: "id", secretKey: "key", intlDomain: () => "" }) as any;

    await plugin.execute();

    assert.deepEqual(calls[0].Hosts, ["abc.test.com"]);
  });
});
