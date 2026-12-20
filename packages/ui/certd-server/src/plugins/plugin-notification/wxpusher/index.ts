import { BaseNotification, IsNotification, NotificationBody, NotificationInput } from "@certd/pipeline";

type WxPusherResponse = {
  status: number;
  data?: {
    code?: number;
    data?: { code?: number }[];
  };
};

@IsNotification({
  name: "wxpusher",
  title: "WxPusher 极简推送",
  desc: "将证书通知发送到个人 WxPusher 客户端",
  i18n: { "en-US": { title: "WxPusher Simple Push", desc: "Send certificate notifications to a personal WxPusher client." } },
  needPlus: false,
})
export class WxPusherNotification extends BaseNotification {
  @NotificationInput({
    title: "SPT",
    component: {
      name: "a-input-password",
      placeholder: "SPT_...",
    },
    helper: "[获取个人推送令牌](https://wxpusher.zjiecode.com/docs/?utm_source=certd#/?id=spt)，请妥善保管。通知标题、正文和详情链接会发送至 WxPusher。",
    required: true,
    encrypt: true,
  })
  spt = "";

  async send(body: NotificationBody): Promise<void> {
    const spt = this.spt?.trim();
    if (!spt || !/^SPT_[a-zA-Z0-9]+$/.test(spt)) {
      throw new Error("请填写一个有效的 WxPusher SPT");
    }

    let response: WxPusherResponse;
    try {
      response = await this.http.request({
        url: "https://wxpusher.zjiecode.com/api/send/message/simple-push",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        timeout: 10000,
        maxRedirects: 0,
        logData: false,
        logRes: false,
        // 响应可能包含 SPT，由插件检查 HTTP 状态，避免通用错误处理记录响应或重发通知。
        returnOriginRes: true,
        validateStatus: () => true,
        data: {
          spt,
          contentType: 1,
          summary: body.title,
          content: body.content || body.title,
          url: body.url,
        },
      });
    } catch {
      throw new Error("WxPusher 请求失败，请检查网络并核对是否已收到通知");
    }

    if (response?.status !== 200) {
      throw new Error("WxPusher 请求失败，HTTP 状态码 " + response?.status);
    }
    const result = response.data;
    if (result?.code !== 1000) {
      throw new Error("WxPusher 未受理通知，请检查 SPT 和通知内容");
    }
    // 请求被受理后，单个收件人仍可能被拒绝。
    const recipients = result.data;
    if (!Array.isArray(recipients) || recipients.length !== 1 || recipients[0]?.code !== 1000) {
      throw new Error("WxPusher 未能为该收件人创建推送任务");
    }
  }
}
