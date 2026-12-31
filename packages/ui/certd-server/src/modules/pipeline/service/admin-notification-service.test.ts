import assert from "node:assert/strict";
import { logger } from "@certd/basic";
import { AdminNotificationService } from "./admin-notification-service.js";
import { NotificationSendReq } from "@certd/pipeline";

describe("AdminNotificationService.send", () => {
  it("给每位管理员发送默认渠道通知并配置邮件兜底，各请求互相独立", async () => {
    const service = new AdminNotificationService();
    const calls: { req: NotificationSendReq; userId: number }[] = [];
    service.userService = { getAdmins: async () => [{ id: 1, email: "a@example.invalid" }, { id: 2 }] } as any;
    service.notificationService = {
      send: async (req: NotificationSendReq, userId: number) => {
        calls.push({ req: { ...req, body: { ...req.body } }, userId });
        req.body.title = "已修改";
      },
    } as any;
    const body = { title: "安全提醒", content: "风险详情" };
    await service.send({ logger, body });
    assert.deepEqual(
      calls.map(call => call.userId),
      [1, 2]
    );
    assert.equal(calls[0].req.useDefault, true);
    assert.equal(calls[0].req.useEmail, true);
    assert.equal(calls[0].req.emailAddress, "a@example.invalid");
    assert.equal(calls[1].req.emailAddress, undefined);
    assert.equal(calls[1].req.body.title, "安全提醒");
    assert.equal(body.title, "安全提醒");
  });

  it("没有管理员时直接返回", async () => {
    const service = new AdminNotificationService();
    service.userService = { getAdmins: async () => [] } as any;
    assert.equal(await service.send({ logger, body: { title: "安全提醒", content: "风险详情" } }), false);
  });

  it("发送失败向调用方传递错误，并尝试通知其他管理员", async () => {
    const service = new AdminNotificationService();
    const recipients: number[] = [];
    service.userService = { getAdmins: async () => [{ id: 1 }, { id: 2 }] } as any;
    service.notificationService = {
      send: async (_req: NotificationSendReq, userId: number) => {
        recipients.push(userId);
        if (userId === 1) {
          throw new Error("发送失败");
        }
      },
    } as any;
    await assert.rejects(() => service.send({ logger, body: { title: "安全提醒", content: "风险详情" } }), /发送失败/);
    assert.deepEqual(recipients, [1, 2]);
  });
});
