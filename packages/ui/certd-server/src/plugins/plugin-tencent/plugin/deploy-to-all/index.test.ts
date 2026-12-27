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

  it("paginates listener certificates before preserving additional certificates", async () => {
    const calls: { api: string; params: any }[] = [];
    class AlbClient {
      async DescribeListenerCertificates(params: any) {
        calls.push({ api: "DescribeListenerCertificates", params });
        if (!params.NextToken) {
          return {
            Certificates: [
              { CertificateId: "old-default", IsDefault: true },
              { CertificateId: "extra-cert-1", IsDefault: false },
            ],
            NextToken: "next-page",
          };
        }
        return {
          Certificates: [{ CertificateId: "extra-cert-2", IsDefault: false }],
        };
      }
      async ModifyListenerAttributes(params: any) {
        calls.push({ api: "ModifyListenerAttributes", params });
        return { RequestId: "request-id" };
      }
    }

    const plugin = new DeployCertToTencentAll();
    plugin.accessId = "access-1";
    plugin.tencentCertId = "new-cert-id";
    plugin.resourceType = "alb";
    plugin.region = "ap-guangzhou";
    plugin.instanceIdList = ["alb-z33w4swQ|lst-gty33zwj"];
    plugin.logger = { info() {}, warn() {}, error() {} } as any;
    plugin.ctx = { utils: { sleep: async () => {} } } as any;
    plugin.getAccess = async () => ({ secretId: "id", secretKey: "key", intlDomain: () => "" }) as any;
    (plugin as any).importRuntime = async (specifier: string) => {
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
        api: "DescribeListenerCertificates",
        params: {
          LoadBalancerId: "alb-z33w4swQ",
          ListenerId: "lst-gty33zwj",
          CertificateType: "SVR",
          MaxResults: 100,
          NextToken: "next-page",
        },
      },
      {
        api: "ModifyListenerAttributes",
        params: {
          LoadBalancerId: "alb-z33w4swQ",
          ListenerId: "lst-gty33zwj",
          CertificateIds: ["new-cert-id", "extra-cert-1", "extra-cert-2"],
        },
      },
    ]);
  });

  it("deploys an extension certificate without replacing the default certificate", async () => {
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

    const plugin = new DeployCertToTencentAll();
    plugin.accessId = "access-1";
    plugin.tencentCertId = "new-cert-id";
    plugin.resourceType = "alb";
    plugin.deployType = "extension";
    plugin.region = "ap-guangzhou";
    plugin.instanceIdList = ["alb-z33w4swQ|lst-gty33zwj"];
    plugin.logger = { info() {}, warn() {}, error() {} } as any;
    plugin.ctx = { utils: { sleep: async () => {} } } as any;
    plugin.getAccess = async () => ({ secretId: "id", secretKey: "key", intlDomain: () => "" }) as any;
    (plugin as any).importRuntime = async (specifier: string) => {
      if (specifier.includes("/alb/v20251030/")) {
        return { v20251030: { Client: AlbClient } };
      }
      throw new Error(`unexpected runtime: ${specifier}`);
    };

    await plugin.execute();

    assert.deepEqual(calls.filter(item => item.api === "ModifyListenerAttributes"), [
      {
        api: "ModifyListenerAttributes",
        params: {
          LoadBalancerId: "alb-z33w4swQ",
          ListenerId: "lst-gty33zwj",
          CertificateIds: ["old-default", "extra-cert", "new-cert-id"],
        },
      },
    ]);
  });

  it("clears expired additional certificates before deploying", async () => {
    const albCalls: { api: string; params: any }[] = [];
    class AlbClient {
      async DescribeListenerCertificates(params: any) {
        albCalls.push({ api: "DescribeListenerCertificates", params });
        return {
          Certificates: [
            { CertificateId: "old-default", IsDefault: true },
            { CertificateId: "expired-extra", IsDefault: false },
            { CertificateId: "valid-extra", IsDefault: false },
          ],
        };
      }
      async DisassociateListenerAdditionalCertificates(params: any) {
        albCalls.push({ api: "DisassociateListenerAdditionalCertificates", params });
        return { RequestId: "request-id" };
      }
      async ModifyListenerAttributes(params: any) {
        albCalls.push({ api: "ModifyListenerAttributes", params });
        return { RequestId: "request-id" };
      }
    }
    class SslClient {
      async request(action: string, params: any) {
        assert.equal(action, "DescribeCertificate");
        const certEndTime = params.CertificateId === "expired-extra" ? "2000-01-01 00:00:00" : "2999-01-01 00:00:00";
        return { CertificateId: params.CertificateId, CertEndTime: certEndTime };
      }
    }

    const plugin = new DeployCertToTencentAll();
    plugin.accessId = "access-1";
    plugin.tencentCertId = "new-cert-id";
    plugin.resourceType = "alb";
    plugin.clearExpiredCert = true;
    plugin.region = "ap-guangzhou";
    plugin.instanceIdList = ["alb-z33w4swQ|lst-gty33zwj"];
    plugin.deployType = "default";
    plugin.logger = { info() {}, warn() {}, error() {} } as any;
    plugin.ctx = { utils: { sleep: async () => {} } } as any;
    plugin.getAccess = async () =>
      ({
        secretId: "id",
        secretKey: "key",
        intlDomain: () => "",
        isIntl: () => false,
        importRuntime: async (specifier: string) => {
          if (specifier.includes("/ssl/v20191205/")) {
            return { v20191205: { Client: SslClient } };
          }
          throw new Error(`unexpected runtime: ${specifier}`);
        },
      }) as any;
    (plugin as any).importRuntime = async (specifier: string) => {
      if (specifier.includes("/alb/v20251030/")) {
        return { v20251030: { Client: AlbClient } };
      }
      throw new Error(`unexpected runtime: ${specifier}`);
    };

    await plugin.execute();

    assert.deepEqual(albCalls.filter(item => item.api === "DisassociateListenerAdditionalCertificates"), [
      {
        api: "DisassociateListenerAdditionalCertificates",
        params: {
          LoadBalancerId: "alb-z33w4swQ",
          ListenerId: "lst-gty33zwj",
          CertificateIds: ["expired-extra"],
        },
      },
    ]);
    assert.deepEqual(albCalls.filter(item => item.api === "ModifyListenerAttributes"), [
      {
        api: "ModifyListenerAttributes",
        params: {
          LoadBalancerId: "alb-z33w4swQ",
          ListenerId: "lst-gty33zwj",
          CertificateIds: ["new-cert-id", "valid-extra"],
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

  it("deploys a GA2.0 default HTTPS listener certificate", async () => {
    const calls: Array<{ api: string; params: any }> = [];
    class Ga2Client {
      async ModifyListener(params: any) {
        calls.push({ api: "ModifyListener", params });
        return { RequestId: "request-id", TaskId: "task-id" };
      }
      async DescribeTaskResult(params: any) {
        assert.equal(params.TaskId, "task-id");
        return { Status: "SUCCESS" };
      }
    }
    const plugin = new DeployCertToTencentAll();
    plugin.accessId = "access-1";
    plugin.tencentCertId = "new-cert-id";
    plugin.resourceType = "ga2";
    plugin.deployType = "default";
    plugin.instanceIdList = ["ga-12345678|lsr-12345678"];
    plugin.logger = { info() {}, warn() {}, error() {} } as any;
    plugin.ctx = { utils: { sleep: async () => {} } } as any;
    plugin.getAccess = async () => ({ secretId: "id", secretKey: "key", intlDomain: () => "" }) as any;
    (plugin as any).importRuntime = async (specifier: string) => {
      if (specifier.includes("/ga2/v20250115/")) {
        return { v20250115: { Client: Ga2Client } };
      }
      throw new Error(`unexpected runtime: ${specifier}`);
    };

    await plugin.execute();

    assert.deepEqual(calls, [
      {
        api: "ModifyListener",
        params: {
          GlobalAcceleratorId: "ga-12345678",
          ListenerId: "lsr-12345678",
          ServerCertificates: ["new-cert-id"],
        },
      },
    ]);
  });

  it("replaces a GA2.0 additional certificate when oldCertificateId is provided", async () => {
    const calls: Array<{ api: string; params: any }> = [];
    class Ga2Client {
      async ReplaceListenerAdditionalCert(params: any) {
        calls.push({ api: "ReplaceListenerAdditionalCert", params });
        return { RequestId: "request-id", TaskId: "task-id" };
      }
      async DescribeTaskResult() {
        return { Status: "SUCCESS" };
      }
    }
    const plugin = new DeployCertToTencentAll();
    plugin.accessId = "access-1";
    plugin.tencentCertId = "new-cert-id";
    plugin.resourceType = "ga2";
    plugin.deployType = "extension";
    plugin.oldCertificateId = "old-cert-id";
    plugin.instanceIdList = ["ga-12345678|lsr-12345678"];
    plugin.logger = { info() {}, warn() {}, error() {} } as any;
    plugin.ctx = { utils: { sleep: async () => {} } } as any;
    plugin.getAccess = async () => ({ secretId: "id", secretKey: "key", intlDomain: () => "" }) as any;
    (plugin as any).importRuntime = async (specifier: string) => {
      if (specifier.includes("/ga2/v20250115/")) {
        return { v20250115: { Client: Ga2Client } };
      }
      throw new Error(`unexpected runtime: ${specifier}`);
    };

    await plugin.execute();

    assert.deepEqual(calls, [
      {
        api: "ReplaceListenerAdditionalCert",
        params: {
          GlobalAcceleratorId: "ga-12345678",
          ListenerId: "lsr-12345678",
          AdditionalCertificate: "new-cert-id",
          OldCertificate: "old-cert-id",
        },
      },
    ]);
  });

  it("deploys an EO managed certificate with ModifyHostsCertificate when zoneId is configured", async () => {
    const calls: any[] = [];
    let clientEndpoint = "";
    class TeoClient {
      constructor(config: any) {
        clientEndpoint = config.profile.httpProfile.endpoint;
      }
      async ModifyHostsCertificate(params: any) {
        calls.push(params);
        return { RequestId: "request-id" };
      }
    }
    const plugin = new DeployCertToTencentAll();
    plugin.accessId = "access-1";
    plugin.tencentCertId = "new-cert-id";
    plugin.resourceType = "teo";
    plugin.zoneId = "zone-123";
    plugin.instanceIdList = ["abc.test.com", "www.test.com"];
    plugin.logger = { info() {}, warn() {}, error() {} } as any;
    plugin.ctx = { utils: { sleep: async () => {} } } as any;
    plugin.getAccess = async () => ({ secretId: "id", secretKey: "key", intlDomain: () => "" }) as any;
    (plugin as any).importRuntime = async (specifier: string) => {
      if (specifier.includes("/teo/v20220901/")) {
        return { v20220901: { Client: TeoClient } };
      }
      throw new Error(`unexpected runtime: ${specifier}`);
    };

    await plugin.execute();

    assert.equal(clientEndpoint, "teo.tencentcloudapi.com");
    assert.deepEqual(calls, [
      {
        ZoneId: "zone-123",
        Hosts: ["abc.test.com", "www.test.com"],
        Mode: "sslcert",
        ServerCertInfo: [{ CertId: "new-cert-id" }],
      },
    ]);
  });
});
