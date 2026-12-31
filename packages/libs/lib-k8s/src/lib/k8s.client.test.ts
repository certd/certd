import assert from "node:assert/strict";
import { ILogger } from "@certd/basic";
import { K8sClient } from "./k8s.client.js";

function createClient(user: Record<string, unknown>, cluster: Record<string, unknown> = {}) {
  const kubeConfigStr = JSON.stringify({
    apiVersion: "v1",
    kind: "Config",
    clusters: [
      { name: "default", cluster: { server: "https://cluster.example", ...cluster } },
      { name: "unused", cluster: { server: "https://other.example", ...cluster } },
    ],
    users: [
      { name: "default", user: { token: "test-token" } },
      { name: "secondary", user },
    ],
    contexts: [{ name: "default", context: { cluster: "default", user: "default" } }],
    "current-context": "default",
  });
  return new K8sClient({ kubeConfigStr, logger: {} as ILogger });
}

describe("K8sClient kubeconfig", () => {
  for (const field of ["exec", "auth-provider", "token-file", "tokenFile", "client-certificate", "client-key"]) {
    it(`拒绝未选中用户条目中的 ${field} 字段`, () => {
      // 空值用于验证字段限制，不触发 SDK 的认证或文件读取。
      assert.throws(() => createClient({ [field]: null }), { message: `kubeconfig 不支持字段 ${field}，请使用内联凭据` });
    });
  }

  it("拒绝 CA 文件字段", () => {
    assert.throws(() => createClient({}, { "certificate-authority": null }), {
      message: "kubeconfig 不支持字段 certificate-authority，请使用内联凭据",
    });
  });

  it("保留内联 token、用户名密码及证书数据", () => {
    const certData = Buffer.from("test-certificate").toString("base64");
    const keyData = Buffer.from("test-key").toString("base64");
    const caData = Buffer.from("test-ca").toString("base64");
    const client = createClient(
      {
        username: "test-user",
        password: "test-password",
        "client-certificate-data": certData,
        "client-key-data": keyData,
      },
      { "certificate-authority-data": caData }
    );
    const kubeconfig = client.getKubeConfig();
    assert.equal(kubeconfig.getCurrentUser().token, "test-token");
    const secondary = kubeconfig.getUser("secondary");
    assert.equal(secondary.username, "test-user");
    assert.equal(secondary.password, "test-password");
    assert.equal(secondary.certData, certData);
    assert.equal(secondary.keyData, keyData);
    assert.equal(kubeconfig.getCurrentCluster().caData, caData);
  });
});
