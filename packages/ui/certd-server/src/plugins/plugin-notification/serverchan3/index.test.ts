/// <reference types="mocha" />
/// <reference types="node" />

import assert from "node:assert/strict";

import type { HttpClient, HttpRequestConfig } from "@certd/basic";

import { ServerChan3Notification } from "./index.js";

function createMockHttp(calls: HttpRequestConfig[]): HttpClient {
  return {
    async request(config: HttpRequestConfig) {
      calls.push(config);
      return { code: 0, message: "success", data: {} };
    },
  } as HttpClient;
}

describe("ServerChan3Notification", () => {
  const sampleBody = {
    title: "证书续期成功",
    content: "域名 demo.example.com 证书已自动续期",
    url: "https://certd.example.com/pipeline/2",
  };

  it("支持直接填写 Server酱 Max (scx-) SendKey 并携带 tags 和 short", async () => {
    const calls: HttpRequestConfig[] = [];
    const notification = new ServerChan3Notification();
    notification.http = createMockHttp(calls);
    notification.apiURL = "  scx-12345-AbCdEfGhIjKlMnOpQrStUvWx  ";
    notification.tags = ["certd", "ssl"];
    notification.short = "续期通知";
    notification.skipSslVerify = false;

    await notification.send(sampleBody);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].url, "https://12345.max.ft07.com/scx-12345-AbCdEfGhIjKlMnOpQrStUvWx.send");
    assert.deepEqual(calls[0].data, {
      text: "证书续期成功",
      desp: "域名 demo.example.com 证书已自动续期\n\n[查看详情](https://certd.example.com/pipeline/2)",
      tags: "certd|ssl",
      short: "续期通知",
    });
  });

  it("支持直接填写 Server酱³ (sctp) SendKey", async () => {
    const calls: HttpRequestConfig[] = [];
    const notification = new ServerChan3Notification();
    notification.http = createMockHttp(calls);
    notification.apiURL = "sctp12345tAbCdEf";

    await notification.send(sampleBody);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://12345.push.ft07.com/send/sctp12345tAbCdEf.send");
  });

  it("支持直接填写 Server酱 Turbo (SCT) SendKey", async () => {
    const calls: HttpRequestConfig[] = [];
    const notification = new ServerChan3Notification();
    notification.http = createMockHttp(calls);
    notification.apiURL = "SCT12345TAbCdEf";

    await notification.send(sampleBody);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://sctapi.ftqq.com/SCT12345TAbCdEf.send");
  });

  it("兼容已配置的完整 ApiURL（SC3 与 Max）", async () => {
    const urls = ["https://12345.push.ft07.com/send/sctp12345tAbCdEf.send", "https://12345.max.ft07.com/scx-12345-AbCdEfGhIjKlMnOpQrStUvWx.send"];

    for (const url of urls) {
      const calls: HttpRequestConfig[] = [];
      const notification = new ServerChan3Notification();
      notification.http = createMockHttp(calls);
      notification.apiURL = `  ${url}  `;

      await notification.send(sampleBody);

      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, url);
    }
  });

  it("非法 scx- SendKey 明确报错、不回退且不泄露密钥", async () => {
    const invalidKeys = ["scx-0-abc", "scx-abc-def", "scx-1-", "scx-1"];

    for (const invalidKey of invalidKeys) {
      const calls: HttpRequestConfig[] = [];
      const notification = new ServerChan3Notification();
      notification.http = createMockHttp(calls);
      notification.apiURL = invalidKey;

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
      assert.equal(calls.length, 0);
    }
  });

  it("空白 ApiURL 明确报错", async () => {
    const calls: HttpRequestConfig[] = [];
    const notification = new ServerChan3Notification();
    notification.http = createMockHttp(calls);
    notification.apiURL = "   ";

    await assert.rejects(async () => {
      await notification.send(sampleBody);
    }, /不能为空/);
    assert.equal(calls.length, 0);
  });
});
