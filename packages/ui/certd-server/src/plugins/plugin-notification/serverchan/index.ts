import { BaseNotification, IsNotification, NotificationBody, NotificationInput } from "@certd/pipeline";

import { resolveServerChanSendUrl } from "./url.js";

@IsNotification({
  name: "serverchan",
  title: "Server酱ᵀ / Max",
  desc: "https://sct.ftqq.com/ | https://doc.max.ft07.com/",
  i18n: { "en-US": { title: "ServerChan Notification", desc: "Send pipeline notifications using ServerChan (Turbo / 3 / Max)." } },
  needPlus: true,
})
export class ServerChanNotification extends BaseNotification {
  @NotificationInput({
    title: "服务地址",
    value: "https://sctapi.ftqq.com",
    helper: "Turbo 版默认地址；填写 Server酱 Max (scx-...) 或 Server酱³ (sctp...) SendKey 时会自动路由到对应官方接口",
    required: true,
  })
  endpoint = "https://sctapi.ftqq.com";

  @NotificationInput({
    title: "SendKey",
    component: {
      placeholder: "SCT... / sctp... / scx-...",
    },
    helper: "支持 Server酱 Turbo (SCT...)、Server酱³ (sctp...) 及 Server酱 Max (scx-...)，区分大小写；[Max 文档](https://doc.max.ft07.com/)",
    required: true,
  })
  sendKey = "";

  @NotificationInput({
    title: "消息通道号",
    component: {
      placeholder: "9|66",
    },
    helper: "可以不填，最多两个通道，[通道配置说明](https://sct.ftqq.com/sendkey)",
    required: false,
  })
  channel: string;

  @NotificationInput({
    title: "是否隐藏IP",
    component: {
      name: "a-switch",
      vModel: "checked",
    },
    required: false,
  })
  noip: boolean;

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
    const url = resolveServerChanSendUrl(this.sendKey, this.endpoint);
    await this.http.request({
      url,
      method: "POST",
      data: {
        text: body.title,
        desp: body.content + "\n\n[查看详情](" + body.url + ")",
      },
      skipSslVerify: this.skipSslVerify,
    });
  }
}
