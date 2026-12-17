import assert from "node:assert/strict";
import { DeployCertToTencentAll } from "./index.js";

describe("DeployCertToTencentAll", () => {
  it("auto maps ALB instance ids to the ALB API and preserves additional certificates", async () => {
    const calls: { api: string; params: any }[] = [];
    class AlbClient {
      async DescribeListenerCertificates(params: any) {
        calls.push({ api: "DescribeListenerCertificates", params });
        return {
          Certificates: [
            { CertificateId: "old-default", IsDefault: true },
            { CertificateId: "extra-cert", IsDefault: false },
          ],
        };
      }
      async ModifyListenerAttributes(params: any) {
        calls.push({ api: "ModifyListenerAttributes", params });
        return { RequestId: "request-id" };
      }
    }
    class SslClient {
      async DeployCertificateInstance() {
        throw new Error("ALB 不应调用 SSL DeployCertificateInstance");
      }
    }

    const plugin = new DeployCertToTencentAll();
    plugin.accessId = "access-1";
    plugin.tencentCertId = "new-cert-id";
    plugin.resourceType = "clb";
    plugin.region = "ap-guangzhou";
    plugin.instanceIdList = ["alb-z33w4swQ|lst-gty33zwj"];
    plugin.logger = { info() {}, warn() {}, error() {} } as any;
    plugin.ctx = { utils: { sleep: async () => {} } } as any;
    plugin.getAccess = async () => ({ secretId: "id", secretKey: "key", intlDomain: () => "" }) as any;
    (plugin as any).importRuntime = async (specifier: string) => {
      if (specifier.includes("/ssl/v20191205/")) {
        return { v20191205: { Client: SslClient } };
      }
      if (specifier.includes("/alb/v20251030/")) {
        return { v20251030: { Client: AlbClient } };
      }
      throw new Error(`unexpected runtime: ${specifier}`);
    };

    await plugin.execute();

    assert.deepEqual(calls, [
      {
        api: "DescribeListenerCertificates",
        params: {
          LoadBalancerId: "alb-z33w4swQ",
          ListenerId: "lst-gty33zwj",
          CertificateType: "SVR",
          MaxResults: 100,
        },
      },
      {
        api: "ModifyListenerAttributes",
        params: {
          LoadBalancerId: "alb-z33w4swQ",
          ListenerId: "lst-gty33zwj",
          CertificateIds: ["new-cert-id", "extra-cert"],
        },
      },
    ]);
  });

  it("rejects non-ALB ids when resourceType is alb", async () => {
    const plugin = new DeployCertToTencentAll();
    plugin.accessId = "access-1";
    plugin.tencentCertId = "new-cert-id";
    plugin.resourceType = "alb";
    plugin.region = "ap-guangzhou";
    plugin.instanceIdList = ["lb-old|lbl-old"];
    plugin.logger = { info() {}, warn() {}, error() {} } as any;
    plugin.ctx = { utils: { sleep: async () => {} } } as any;
    plugin.getAccess = async () => ({ secretId: "id", secretKey: "key", intlDomain: () => "" }) as any;
    (plugin as any).importRuntime = async () => ({ v20191205: { Client: class {} } });

    await assert.rejects(() => plugin.execute(), /资源类型为 ALB/);
  });
});
