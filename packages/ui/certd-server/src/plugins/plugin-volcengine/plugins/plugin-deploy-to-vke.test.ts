/// <reference types="mocha" />

import assert from "node:assert/strict";
import { utils } from "@certd/basic";

import { VolcengineDeployToVKE } from "./plugin-deploy-to-vke.js";
import { CertInfo } from "@certd/plugin-cert";

describe("VolcengineDeployToVKE", () => {
  it("uses a single-select cluster field", () => {
    const clusterInput = (VolcengineDeployToVKE as any).define.input.clusterId;

    assert.equal(clusterInput.component.single, true);
    assert.equal(clusterInput.component.mode, "tags");
  });

  it("sends the configured string ClusterId", async () => {
    const plugin = new VolcengineDeployToVKE();
    plugin.clusterId = "cc1234567890123456789";
    plugin.kubeconfigType = "Public";
    plugin.logger = { info: () => undefined } as any;

    let createRequestBody: any;
    const kubeconfig = ["apiVersion: v1", "clusters:", "- cluster:", "    server: https://example.com", "  name: vke", "contexts: []", "current-context: vke"].join("\n");
    const vkeService = {
      request: async (req: any) => {
        if (req.action === "CreateKubeconfig") {
          createRequestBody = req.body;
          return { Result: { Id: "kc-123" } };
        } else if (req.action === "ListKubeconfigs") {
          return { Result: { Items: [{ Id: "kc-123", Kubeconfig: Buffer.from(kubeconfig).toString("base64") }] } };
        }
        return {};
      },
    };
    const kubeconfigStr = await (plugin as any).createKubeconfig({ vkeService });

    assert.equal(createRequestBody.ClusterId, "cc1234567890123456789");
    assert.equal(kubeconfigStr, kubeconfig);
  });

  it("decodes the base64 kubeconfig returned by VKE", async () => {
    const plugin = new VolcengineDeployToVKE();
    plugin.clusterId = "cc1234567890123456789";
    plugin.kubeconfigType = "Public";

    const kubeconfig = ["apiVersion: v1", "clusters:", "- cluster:", "    server: https://example.com", "  name: vke", "contexts: []", "current-context: vke"].join("\n");

    const vkeService = {
      request: async () => ({
        Result: {
          Items: [{ Id: "kc-123", Kubeconfig: Buffer.from(kubeconfig).toString("base64") }],
        },
      }),
    };

    const result = await (plugin as any).getKubeconfig({ vkeService, kubeconfigId: "kc-123" });

    assert.equal(result, kubeconfig);
  });

  it("revokes expired kubeconfigs across pages and reuses a valid one", async () => {
    const plugin = new VolcengineDeployToVKE();
    plugin.clusterId = "cc123";
    plugin.kubeconfigType = "Public";
    plugin.logger = { info: () => undefined } as unknown as typeof plugin.logger;

    const kubeconfig = "apiVersion: v1\nclusters: []";
    const encodedConfig = Buffer.from(kubeconfig).toString("base64");
    const expiredTime = "2022-05-06T02:49:19Z";
    const filter = { ClusterIds: ["cc123"], Types: ["Public"], UserIds: [123] };
    const events: unknown[] = [];
    const vkeService = {
      request: async (req: { action: string; method: string; body: { Filter?: { Ids?: string[] }; PageNumber?: number } }) => {
        events.push(req);
        if (req.action === "DeleteKubeconfigs") {
          return {};
        }
        if (req.body.Filter?.Ids) {
          return { Result: { Items: [] } };
        }
        if (req.body.PageNumber === 2) {
          return { Result: { TotalCount: 11, Items: [{ Id: "expired-2", ExpireTime: expiredTime }] } };
        }
        const validItems = Array.from({ length: 8 }, (_, index) => ({
          Id: `valid-${index}`,
          ExpireTime: "2099-01-01T00:00:00Z",
          Kubeconfig: encodedConfig,
        }));
        return {
          Result: {
            TotalCount: 11,
            Items: [{ Id: "expired-1", ExpireTime: expiredTime }, ...validItems, { Id: "unknown", ExpireTime: "invalid" }],
          },
        };
      },
    };
    const originalSleep = utils.sleep;
    utils.sleep = async (ms: number) => {
      events.push(ms);
    };
    try {
      assert.equal(await plugin.getOrCreateKubeconfig({ vkeService, userId: 123 }), kubeconfig);
    } finally {
      utils.sleep = originalSleep;
    }

    const ids = ["expired-1", "expired-2"];
    assert.deepEqual(events, [
      { action: "ListKubeconfigs", method: "POST", body: { Filter: filter, PageNumber: 1, PageSize: 10 } },
      { action: "ListKubeconfigs", method: "POST", body: { Filter: filter, PageNumber: 2, PageSize: 10 } },
      { action: "DeleteKubeconfigs", method: "POST", body: { ClusterId: "cc123", Ids: ids } },
      5000,
      { action: "ListKubeconfigs", method: "POST", body: { Filter: { ...filter, Ids: ids }, PageNumber: 1, PageSize: 10 } },
    ]);
  });

  for (const deleteError of ["NotFound", "AccessDenied"]) {
    it(`creates a new kubeconfig after checking a ${deleteError} deletion response`, async () => {
      const plugin = new VolcengineDeployToVKE();
      plugin.clusterId = "cc123";
      plugin.kubeconfigType = "Public";
      const warnings: string[] = [];
      plugin.logger = {
        info: () => undefined,
        warn: (message: string) => {
          warnings.push(message);
        },
      } as unknown as typeof plugin.logger;

      const kubeconfig = "apiVersion: v1\nclusters: []";
      const expiredItems = [{ Id: "expired", ExpireTime: "2022-05-06T02:49:19Z" }];
      const actions: string[] = [];
      const vkeService = {
        request: async (req: { action: string; body: { Filter?: { Ids?: string[] } } }) => {
          actions.push(req.action);
          if (req.action === "DeleteKubeconfigs") {
            throw new Error(deleteError);
          }
          if (req.action === "CreateKubeconfig") {
            return { Result: { Id: "new" } };
          }
          const ids = req.body.Filter?.Ids;
          if (ids?.includes("expired") && deleteError === "NotFound") {
            return { Result: { Items: [] } };
          }
          if (ids?.includes("new")) {
            return { Result: { Items: [{ Id: "new", Kubeconfig: Buffer.from(kubeconfig).toString("base64") }] } };
          }
          return { Result: { Items: expiredItems } };
        },
      };
      const originalSleep = utils.sleep;
      utils.sleep = async () => {};
      try {
        assert.equal(await plugin.getOrCreateKubeconfig({ vkeService, userId: 123 }), kubeconfig);
      } finally {
        utils.sleep = originalSleep;
      }

      assert.deepEqual(actions, ["ListKubeconfigs", "DeleteKubeconfigs", "ListKubeconfigs", "CreateKubeconfig", "ListKubeconfigs"]);
      if (deleteError === "NotFound") {
        assert.deepEqual(warnings, []);
      } else {
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /expired.*AccessDenied/);
      }
    });
  }

  it("formats Kubernetes forbidden errors with VKE RBAC guidance", () => {
    const plugin = new VolcengineDeployToVKE();
    plugin.clusterId = "cc1234567890123456789";
    plugin.namespace = "default";

    const message = (plugin as any).formatK8sError({
      status: "Failure",
      message: 'secrets "aaaa" is forbidden: User "2100656669-kd7ubde6lsvqbdgsa40t0" cannot get resource "secrets" in API group "" in the namespace "default"',
      reason: "Forbidden",
      details: { name: "aaaa", kind: "secrets" },
      code: 403,
    });

    assert.match(message, /VKE集群RBAC权限不足/);
    assert.match(message, /用户ID:2100656669/);
    assert.match(message, /命名空间:default/);
    assert.match(message, /secrets get\/create\/update\/patch/);
  });

  it("explains missing ingress names with available choices", async () => {
    const plugin = new VolcengineDeployToVKE();
    plugin.targetType = "ingress";
    plugin.namespace = "default";
    plugin.ingressName = "ingress-nginx-controller";

    await assert.rejects(
      () =>
        (plugin as any).getTargetSecretNames({
          getIngressList: async () => ({
            items: [{ metadata: { name: "app-web" } }, { metadata: { name: "api-web" } }],
          }),
        }),
      /当前命名空间可用Ingress:app-web,api-web/
    );
  });

  it("creates Secret with cert_center format for new non-tls secrets", async () => {
    const plugin = new VolcengineDeployToVKE();
    plugin.namespace = "default";
    plugin.targetType = "secret";
    plugin.secretName = "test-tls";
    plugin.createOnNotFound = true;
    plugin.logger = { info: () => undefined } as any;
    plugin.appendTimeSuffix = (s: string) => s + "-test";

    let secretBody: any;
    await (plugin as any).patchCertSecret({
      certId: "cert-abc123",
      k8sClient: {
        patchSecret: async (opts: any) => {
          secretBody = opts.body;
          return {};
        },
        client: {
          readNamespacedSecret: async () => {
            throw Object.assign(new Error("Not Found"), { response: { body: { code: 404 } } });
          },
        },
      },
      secretNames: ["test-tls"],
    });

    assert.equal(secretBody.type, "Opaque");
    assert.equal(secretBody.data["cert_id"], Buffer.from("cert-abc123").toString("base64"));
    assert.equal(secretBody.data["cert_source"], Buffer.from("cert_center").toString("base64"));
  });

  it("uses tls.crt/tls.key format for kubernetes.io/tls secrets", async () => {
    const plugin = new VolcengineDeployToVKE();
    plugin.namespace = "default";
    plugin.targetType = "secret";
    plugin.secretName = "test-tls";
    plugin.logger = { info: () => undefined } as any;
    plugin.appendTimeSuffix = (s: string) => s + "-test";
    plugin.cert = { crt: "MY_CRT", key: "MY_KEY" } as CertInfo;

    let secretBody: any;
    await (plugin as any).patchCertSecret({
      certId: "cert-abc123",
      k8sClient: {
        patchSecret: async (opts: any) => {
          secretBody = opts.body;
          return {};
        },
        client: {
          readNamespacedSecret: async () => ({
            body: { type: "kubernetes.io/tls" },
          }),
        },
      },
      secretNames: ["test-tls"],
    });

    assert.equal(secretBody.data["tls.crt"], Buffer.from("MY_CRT").toString("base64"));
    assert.equal(secretBody.data["tls.key"], Buffer.from("MY_KEY").toString("base64"));
  });
});
