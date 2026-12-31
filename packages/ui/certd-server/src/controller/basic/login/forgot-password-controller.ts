import { ALL, Body, Controller, Inject, Post, Provide } from "@midwayjs/core";
import { BaseController, CommonException, Constants, SysSettingsService } from "@certd/lib-server";
import { CodeService } from "../../../modules/basic/service/code-service.js";
import { UserService } from "../../../modules/sys/authority/service/user-service.js";
import { LoginService } from "../../../modules/login/service/login-service.js";
import { AuditType } from "../../../modules/sys/enterprise/service/audit-constants.js";
import { ForgotPasswordReq } from "../../../modules/login/dto/forgot-password.js";

/**
 */
@Provide()
@Controller("/api")
export class ForgotPasswordController extends BaseController {
  @Inject()
  loginService: LoginService;
  @Inject()
  userService: UserService;
  @Inject()
  codeService: CodeService;

  @Inject()
  sysSettingsService: SysSettingsService;

  getAuditType(): string {
    return AuditType.login.value;
  }

  @Post("/forgotPassword", { description: Constants.per.guest, summary: "找回密码" })
  public async forgotPassword(
    @Body(ALL)
    body: ForgotPasswordReq
  ) {
    const sysSettings = await this.sysSettingsService.getPublicSettings();
    if (!sysSettings.selfServicePasswordRetrievalEnabled) {
      throw new CommonException("暂未开启自助找回");
    }

    ForgotPasswordReq.validate(body);

    if (body.type === "email") {
      this.codeService.checkEmailCode({
        verificationType: "forgotPassword",
        email: body.input,
        validateCode: body.validateCode,
        maxErrorCount: 5,
        throwError: true,
      });
    } else if (body.type === "mobile") {
      await this.codeService.checkSmsCode({
        verificationType: "forgotPassword",
        mobile: body.input,
        phoneCode: body.phoneCode,
        smsCode: body.validateCode,
        maxErrorCount: 5,
        throwError: true,
      });
    } else {
      throw new CommonException("暂不支持的找回类型,请联系管理员找回");
    }
    const { id, username } = await this.userService.forgotPassword(body);
    if (username) {
      this.loginService.clearCacheOnSuccess(username);
    }
    this.auditLog({ userId: id, content: "用户请求找回密码" });
    return this.ok();
  }
}
