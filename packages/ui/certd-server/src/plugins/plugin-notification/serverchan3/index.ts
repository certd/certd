import { BaseNotification, IsNotification, NotificationBody, NotificationInput } from "@certd/pipeline";

import { resolveServerChan3TargetUrl } from "../serverchan/url.js";

@IsNotification({
  name: "serverchan3",
  title: "Server酱³ / Max",
  desc: "https://doc.sc3.ft07.com/serverchan3 | https://doc.max.ft07.com/",
  i18n: { "en-US": { title: "ServerChan 3 / Max Notification", desc: "Send pipeline notifications using ServerChan 3 or ServerChan Max." } },
  needPlus: true,
})
export class ServerChan3Notification extends BaseNotification {
  @NotificationInput({
    title: "ApiURL / SendKey",
    component: {
      placeholder: "SendKey (sctp.../scx-...) 或完整 ApiURL，如 https://uid.max.ft07.com/scx-xxx.send",
    },
    helper: "支持直接填写 Server酱³ (sctp...) / Server酱 Max (scx-...) SendKey（自动路由，区分大小写），或填写完整 ApiURL；[Max 文档](https://doc.max.ft07.com/)",
    required: true,
  })
  apiURL = "";

  @NotificationInput({
    title: "标签Tags",
    component: {
      name: "a-select",
      vModel: "value",
      mode: "tags",
      open: false,
    },
    helper: "支持多个，回车后填写下一个",
    required: false,
  })
  tags: string[];

  @NotificationInput({
    title: "short",
    required: false,
  })
  short: string;

  @NotificationInput({
    title: "忽略证书校验",
    value: false,
    component: {
      name: "a-switch",
      vModel: "checked",
    },
    required: false,
  })
  skipSslVerify: boolean;

  async send(body: NotificationBody) {
    const url = resolveServerChan3TargetUrl(this.apiURL);
    await this.http.request({
      url,
      method: "POST",
      data: {
        text: body.title,
        desp: body.content + "\n\n[查看详情](" + body.url + ")",
        tags: this.tags?.join("|") || undefined,
        short: this.short,
      },
      skipSslVerify: this.skipSslVerify,
    });
  }
}
