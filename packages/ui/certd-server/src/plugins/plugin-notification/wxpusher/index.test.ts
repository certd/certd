/// <reference types="mocha" />
/// <reference types="node" />

import assert from "node:assert/strict";

import type { HttpClient, HttpRequestConfig } from "@certd/basic";

import { WxPusherNotification } from "./index.js";

function setup(response: unknown) {
  const calls: HttpRequestConfig[] = [];
  const notification = new WxPusherNotification();
  notification.spt = "  SPT_example  ";
  notification.http = {
    async request(config: HttpRequestConfig) {
      calls.push(config);
      if (response instanceof Error) {
        throw response;
      }
      return response;
    },
  } as HttpClient;
  return { notification, calls };
}

describe("WxPusherNotification", () => {
  const body = {
    title: "证书续期成功",
    content: "证书已更新\n域名 *.example.org",
    url: "https://certd.example.org/pipeline/2",
  };
  const success = { status: 200, data: { code: 1000, data: [{ code: 1000 }] } };

  it("仅通过 HTTPS 请求体发送单个 SPT 和通知内容", async () => {
    const { notification, calls } = setup(success);
    await notification.send({ ...body, userId: 1, attachments: ["private"] });

    assert.equal(calls.length, 1);
    const [request] = calls;
    assert.equal(request.url, "https://wxpusher.zjiecode.com/api/send/message/simple-push");
    assert.equal(request.method, "POST");
    assert.equal(request.maxRedirects, 0);
    assert.equal(request.timeout, 10000);
    assert.equal(request.returnOriginRes, true);
    assert.equal(request.logData, false);
    assert.equal(request.logRes, false);
    assert.deepEqual(request.data, {
      spt: "SPT_example",
      contentType: 1,
      summary: body.title,
      content: body.content,
      url: body.url,
    });
  });

  it("正文为空时仍可发送只有标题的通知", async () => {
    const { notification, calls } = setup(success);
    await notification.send({ title: body.title, content: "" });
    assert.equal(calls[0].data.content, body.title);
  });

  it("拒绝空值、错误类型的令牌和多个 SPT，不发送请求", async () => {
    const { notification, calls } = setup(success);
    for (const token of [" ", "AT_example", "SPT_", "SPT_a,SPT_b", "SPT_a SPT_b"]) {
      notification.spt = token;
      await assert.rejects(notification.send(body), /请填写.*SPT/);
    }
    assert.equal(calls.length, 0);
  });

  it("HTTP 和业务响应任一失败都不应判定为发送成功", async () => {
    for (const response of [
      { ...success, status: 503 },
      { status: 200, data: { code: 1001, data: [{ code: 1000 }] } },
      { status: 200, data: { code: 1000 } },
      { status: 200, data: { code: 1000, data: [] } },
      { status: 200, data: { code: 1000, data: [null] } },
      { status: 200, data: { code: 1000, data: [{ code: 1001 }] } },
      { status: 200, data: { code: 1000, data: [{ code: 1000 }, { code: 1001 }] } },
    ]) {
      const { notification } = setup(response);
      await assert.rejects(notification.send(body), /WxPusher/);
    }
  });

  it("网络和接口异常均不泄露 SPT，不自动重发", async () => {
    for (const response of [
      new Error("timeout SPT_example"),
      { status: 200, data: { code: 1001, msg: "SPT_example" } },
      { status: 200, data: { code: 1000, data: [{ code: 1001, status: "SPT_example" }] } },
    ]) {
      const { notification, calls } = setup(response);
      await assert.rejects(notification.send(body), (error: Error) => {
        assert.match(error.message, /WxPusher/);
        assert.doesNotMatch(error.message, /SPT_example/);
        return true;
      });
      assert.equal(calls.length, 1);
    }
  });
});
