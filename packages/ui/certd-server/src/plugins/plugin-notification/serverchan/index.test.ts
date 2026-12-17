/// <reference types="mocha" />
/// <reference types="node" />

import assert from "node:assert/strict";

import type { HttpClient, HttpRequestConfig } from "@certd/basic";

import { ServerChanNotification } from "./index.js";

function createMockHttp(calls: HttpRequestConfig[]): HttpClient {
  return {
    async request(config: HttpRequestConfig) {
      calls.push(config);
      return { code: 0, message: "success", data: {} };
    },
  } as HttpClient;
}

describe("ServerChanNotification", () => {
  const sampleBody = {
    title: "证书申请成功",
    content: "域名 example.com 证书已更新",
    url: "https://certd.example.com/pipeline/1",
  };

  it("支持 Server酱 Max (scx-) 自动路由并严格保留大小写", async () => {
    const calls: HttpRequestConfig[] = [];
    const notification = new ServerChanNotification();
    notification.http = createMockHttp(calls);
    notification.sendKey = "  scx-12345-AbCdEfGhIjKlMnOpQrStUvWx  ";
    notification.skipSslVerify = true;

    await notification.send(sampleBody);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].url, "https://12345.max.ft07.com/scx-12345-AbCdEfGhIjKlMnOpQrStUvWx.send");
    assert.deepEqual(calls[0].data, {
      text: "证书申请成功",
      desp: "域名 example.com 证书已更新\n\n[查看详情](https://certd.example.com/pipeline/1)",
    });
    assert.equal(calls[0].skipSslVerify, true);
  });

  it("支持 Server酱³ (sctp) 自动路由", async () => {
    const calls: HttpRequestConfig[] = [];
    const notification = new ServerChanNotification();
    notification.http = createMockHttp(calls);
    notification.sendKey = "sctp12345tAbCdEf";

    await notification.send(sampleBody);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].url, "https://12345.push.ft07.com/send/sctp12345tAbCdEf.send");
  });

  it("兼容 Server酱 Turbo (SCT) 默认路由", async () => {
    const calls: HttpRequestConfig[] = [];
    const notification = new ServerChanNotification();
    notification.http = createMockHttp(calls);
    notification.sendKey = "SCT12345TAbCdEf";

    await notification.send(sampleBody);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].url, "https://sctapi.ftqq.com/SCT12345TAbCdEf.send");
  });

  it("Turbo SendKey 保留自定义 endpoint 兼容性", async () => {
    const calls: HttpRequestConfig[] = [];
    const notification = new ServerChanNotification();
    notification.http = createMockHttp(calls);
    notification.endpoint = "https://proxy.example.com/";
    notification.sendKey = "SCT12345TAbCdEf";

    await notification.send(sampleBody);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://proxy.example.com/SCT12345TAbCdEf.send");
  });

  it("前缀匹配严格区分大小写（SCX- 不视为 scx- 且不改写大小写）", async () => {
    const calls: HttpRequestConfig[] = [];
    const notification = new ServerChanNotification();
    notification.http = createMockHttp(calls);
    notification.sendKey = "SCX-12345-AbCdEf";

    await notification.send(sampleBody);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://sctapi.ftqq.com/SCX-12345-AbCdEf.send");
  });

  it("非法 scx- SendKey 明确报错、不回退到 sctapi 且不泄露密钥", async () => {
    const invalidKeys = ["scx-0-abc", "scx-abc-def", "scx-1-", "scx-1", "scx-123456789012345678901-AbCd"];

    for (const invalidKey of invalidKeys) {
      const calls: HttpRequestConfig[] = [];
      const notification = new ServerChanNotification();
      notification.http = createMockHttp(calls);
      notification.sendKey = invalidKey;

      await assert.rejects(
        async () => {
          await notification.send(sampleBody);
        },
        (err: Error) => {
          assert.ok(err instanceof Error);
          assert.ok(!err.message.includes(invalidKey), "错误信息不应包含原始 SendKey");
          assert.ok(!err.message.includes("sctapi.ftqq.com"));
          return true;
        }
      );
      assert.equal(calls.length, 0, `非法 key (${invalidKey}) 不应发起 HTTP 请求`);
    }
  });

  it("非法 sctp SendKey 明确报错、不回退且不泄露密钥", async () => {
    const invalidKeys = ["sctpabc", "sctp-123", "sctp12345"];

    for (const invalidKey of invalidKeys) {
      const calls: HttpRequestConfig[] = [];
      const notification = new ServerChanNotification();
      notification.http = createMockHttp(calls);
      notification.sendKey = invalidKey;

      await assert.rejects(
        async () => {
          await notification.send(sampleBody);
        },
        (err: Error) => {
          assert.ok(err instanceof Error);
          assert.ok(!err.message.includes(invalidKey), "错误信息不应包含原始 SendKey");
          return true;
        }
      );
      assert.equal(calls.length, 0);
    }
  });

  it("空白 SendKey 明确报错", async () => {
    const calls: HttpRequestConfig[] = [];
    const notification = new ServerChanNotification();
    notification.http = createMockHttp(calls);
    notification.sendKey = "   ";

    await assert.rejects(async () => {
      await notification.send(sampleBody);
    }, /不能为空/);
    assert.equal(calls.length, 0);
  });
});
