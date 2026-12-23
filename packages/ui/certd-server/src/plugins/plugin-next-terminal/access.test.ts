import assert from "node:assert/strict";
import { NextTerminalAccess } from "./access.js";

function createAccess(baseUrl = "https://nt.example.com:8088", apiToken = "NT_token", handler?: (config: any) => any) {
  const requests: any[] = [];
  const access = new NextTerminalAccess();
  access.baseUrl = baseUrl;
  access.apiToken = apiToken;
  access.ctx = {
    logger: { info() {}, debug() {} },
    http: {
      async request(config: any) {
        requests.push(config);
        if (handler) {
          return await handler(config);
        }
        return { total: 1, items: [{ id: "cert-1", commonName: "example.com" }] };
      },
    },
  } as any;
  return { access, requests };
}

describe("NextTerminalAccess", () => {
  it("兼容带 /api 后缀的系统地址，并使用去空白后的 API 令牌请求证书分页", async () => {
    const { access, requests } = createAccess(" https://nt.example.com:8088/api/ ", " NT_token \n");
    const res = await access.GetCertificateList({ pageNo: 2, pageSize: 20 });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "/api/admin/certificates/paging");
    assert.equal(requests[0].baseURL, "https://nt.example.com:8088");
    assert.equal(requests[0].method, "GET");
    assert.deepEqual(requests[0].headers, {
      "X-Auth-Token": "NT_token",
      "Content-Type": "application/json",
    });
    assert.deepEqual(requests[0].params, {
      pageIndex: 2,
      pageSize: 20,
      sortOrder: "ascend",
      sortField: "notAfter",
    });
    assert.deepEqual(res, { total: 1, list: [{ id: "cert-1", commonName: "example.com" }] });
  });

  it("按新版证书接口更新 imported 证书", async () => {
    const { access, requests } = createAccess();
    await access.UpdateCertificate({
      certId: "cert-1",
      commonName: "example.com",
      crt: "CERT",
      key: "KEY",
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "/api/admin/certificates/cert-1");
    assert.equal(requests[0].method, "PUT");
    assert.equal(requests[0].headers["X-Auth-Token"], "NT_token");
    assert.deepEqual(requests[0].data, {
      commonName: "example.com",
      type: "imported",
      id: "cert-1",
      certificate: "CERT",
      privateKey: "KEY",
      renewBefore: 30,
    });
  });

  it("系统地址或 API 令牌为空时，请求前报错", async () => {
    for (const item of [
      { baseUrl: "", apiToken: "NT_token", message: /系统地址不能为空/ },
      { baseUrl: "https://nt.example.com:8088", apiToken: "  ", message: /API令牌不能为空/ },
    ]) {
      const { access, requests } = createAccess(item.baseUrl, item.apiToken);
      await assert.rejects(access.GetCertificateList({}), item.message);
      assert.equal(requests.length, 0);
    }
  });

  it("API 返回业务错误码时抛出服务端消息", async () => {
    const { access } = createAccess("https://nt.example.com:8088", "NT_token", async () => {
      return { code: 403, message: "API Key 接入已关闭" };
    });
    await assert.rejects(access.GetCertificateList({}), /API Key 接入已关闭/);
  });

  it("测试按钮通过证书分页接口验证授权", async () => {
    const { access, requests } = createAccess();
    assert.equal(await access.onTestRequest(), "ok");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "/api/admin/certificates/paging");
  });
});
