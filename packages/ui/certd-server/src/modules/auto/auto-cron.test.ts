import assert from "node:assert/strict";
import esmock from "esmock";

const { AutoCron } = await esmock("./auto-cron.js", {
  "@certd/plus-core": {
    getPlusInfo: () => ({ originVipType: "pro", expireTime: Date.now() + 3 * 24 * 60 * 60 * 1000 + 100000 }),
    isPlus: () => true,
  },
});

describe("AutoCron VIP 到期通知", () => {
  it("通过管理员通知服务发送一条包含原有内容的通知", async () => {
    const autoCron = new AutoCron();
    let task: any;
    const notifications: any[] = [];
    autoCron.cron = {
      register(req: any) {
        task = req;
      },
    } as any;
    autoCron.sysSettingsService = {
      async getSetting() {
        return { title: "Certd" };
      },
    } as any;
    autoCron.notificationService = {
      async getBindUrl(path: string) {
        return `https://example.invalid${path}`;
      },
    } as any;
    autoCron.adminNotificationService = {
      async send(req: any) {
        notifications.push(req);
        return true;
      },
    } as any;

    autoCron.registerPlusExpireCheckCron();
    await task.job();

    assert.equal(task.name, "plus-expire-check");
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].body.title, "vip(专业版)即将到期");
    assert.match(notifications[0].body.content, /Certd vip \(专业版\)剩余3天/);
    assert.equal(notifications[0].body.errorMessage, notifications[0].body.title);
    assert.equal(notifications[0].body.url, "https://example.invalid");
    assert.equal(notifications[0].body.notificationType, "vipExpireRemind");
  });
});
