import { Inject, Provide, Scope, ScopeEnum } from "@midwayjs/core";
import { NotificationSendReq } from "@certd/pipeline";
import { UserService } from "../../sys/authority/service/user-service.js";
import { NotificationService } from "./notification-service.js";

@Provide()
@Scope(ScopeEnum.Request, { allowDowngrade: true })
export class AdminNotificationService {
  @Inject()
  userService: UserService;

  @Inject()
  notificationService: NotificationService;

  async send(req: Pick<NotificationSendReq, "logger" | "body">): Promise<boolean> {
    const admins = await this.userService.getAdmins();
    if (admins.length === 0) {
      return false;
    }
    await Promise.all(
      admins.map(admin =>
        this.notificationService.send(
          {
            useDefault: true,
            useEmail: true,
            emailAddress: admin.email,
            logger: req.logger,
            // 通知服务会为非邮件渠道修改标题，每位管理员使用独立的通知正文。
            body: { ...req.body },
          },
          admin.id
        )
      )
    );
    return true;
  }
}
