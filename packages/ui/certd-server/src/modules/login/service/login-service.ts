import { Config, Inject, Provide, Scope, ScopeEnum } from "@midwayjs/core";
import { UserService } from "../../sys/authority/service/user-service.js";
import jwt from "jsonwebtoken";
import { AuthException, CommonException, Need2FAException, SysPrivateSettings, SysSettingsService } from "@certd/lib-server";
import { RoleService } from "../../sys/authority/service/role-service.js";
import { UserEntity } from "../../sys/authority/entity/user.js";
import { cache, logger, securityCache, utils } from "@certd/basic";
import { LoginErrorException } from "@certd/lib-server";
import { CodeService } from "../../basic/service/code-service.js";
import { TwoFactorService } from "../../mine/service/two-factor-service.js";
import { UserSettingsService } from "../../mine/service/user-settings-service.js";
import { isPlus } from "@certd/plus-core";
import { AddonService } from "@certd/lib-server";
import { OauthBoundService } from "./oauth-bound-service.js";
import { PasskeyService } from "./passkey-service.js";
import { InviteService, RiskRecordService } from "@certd/commercial-core";
import { EntityManager } from "typeorm";
import { normalizeMappedIp, resolveClientIp } from "../../acme-server/protocol/acme-access.js";
import { isIP } from "node:net";
import { IMidwayKoaContext } from "@midwayjs/koa";
import { AdminNotificationService } from "../../pipeline/service/admin-notification-service.js";

const PASSWORD_LOGIN_GRACE_PERIOD_SECONDS = 10 * 60;
const PASSWORD_BRUTE_FORCE_WINDOW_MS = 15 * 60 * 1000;
const PASSWORD_BRUTE_FORCE_THRESHOLD = 10;
const PASSWORD_BRUTE_FORCE_ALERT_COOLDOWN_MS = 60 * 60 * 1000;
const PASSKEY_LOGIN_MAX_FAILURES = 50;
const PASSKEY_IP_MAX_FAILURES = 100;
const PASSKEY_LOGIN_FAIL_WINDOW_MS = 15 * 60 * 1000;
const PASSKEY_CHALLENGE_LIMIT = 60;
const PASSKEY_CHALLENGE_WINDOW_MS = 5 * 60 * 1000;

/**
 */
@Provide()
@Scope(ScopeEnum.Request, { allowDowngrade: true })
export class LoginService {
  @Inject()
  ctx: IMidwayKoaContext;

  @Inject()
  userService: UserService;
  @Inject()
  roleService: RoleService;

  @Inject()
  codeService: CodeService;
  @Config("auth.jwt")
  private jwt: any;
  @Config("koa.trustProxyCidrs")
  private trustProxyCidrs: string[] = ["127.0.0.0/8", "::1/128"];

  @Inject()
  sysSettingsService: SysSettingsService;
  @Inject()
  userSettingsService: UserSettingsService;
  @Inject()
  twoFactorService: TwoFactorService;
  @Inject()
  addonService: AddonService;
  @Inject()
  oauthBoundService: OauthBoundService;

  @Inject()
  passkeyService: PasskeyService;

  @Inject()
  riskRecordService: RiskRecordService;

  @Inject("notificationService")
  notificationService: any;

  @Inject()
  adminNotificationService: AdminNotificationService;

  @Inject()
  inviteService: InviteService;

  private resolveRequestIp(ctx: any): string | null {
    const socketIp = ctx?.req?.socket?.remoteAddress || ctx?.request?.socket?.remoteAddress || ctx?.socket?.remoteAddress || ctx?.ip;
    const xff = ctx?.get?.("x-forwarded-for") || ctx?.headers?.["x-forwarded-for"];
    const trusted = Array.isArray(this.trustProxyCidrs) && this.trustProxyCidrs.length ? this.trustProxyCidrs : ["127.0.0.0/8", "::1/128"];
    return resolveClientIp(String(socketIp || ""), xff, trusted) || null;
  }

  checkIsBlocked(username: string) {
    const blockDurationKey = `login_block_duration:${username}`;
    const value = cache.get(blockDurationKey);
    if (value) {
      const ttl = cache.getRemainingTTL(blockDurationKey);
      const leftMin = Math.ceil(ttl / 1000 / 60);
      throw new CommonException(`账号被锁定，请${leftMin}分钟后重试`);
    }
  }

  clearCacheOnSuccess(username: string) {
    cache.delete(`login_error_times:${username}`);
    cache.delete(`login_block_times:${username}`);
    cache.delete(`login_block_duration:${username}`);
  }

  addErrorTimes(username: string, errorMessage: string, userId?: number) {
    const errorTimesKey = `login_error_times:${username}`;
    const blockTimesKey = `login_block_times:${username}`;
    const blockDurationKey = `login_block_duration:${username}`;
    let blockTimes = cache.get(blockTimesKey);
    // let maxWaitMin = 2;
    const maxRetryTimes = blockTimes > 1 ? 3 : 5;
    if (blockTimes == null) {
      blockTimes = 3;
    }
    // maxWaitMin = maxWaitMin * blockTimes;
    // let ttl = maxWaitMin * 60 * 1000;

    let errorTimes = cache.get(errorTimesKey);

    if (errorTimes == null) {
      errorTimes = 0;
    }
    errorTimes += 1;
    const ttl24H = 24 * 60 * 60 * 1000;
    cache.set(errorTimesKey, errorTimes, {
      ttl: ttl24H,
    });
    if (errorTimes > maxRetryTimes) {
      blockTimes += 1;
      cache.set(blockTimesKey, blockTimes, {
        ttl: ttl24H,
      });
      //按照block次数指数递增，最长24小时
      const ttl = Math.min(blockTimes * blockTimes * 60 * 1000, ttl24H);
      const leftMin = Math.ceil(ttl / 1000 / 60);
      cache.set(blockDurationKey, 1, {
        ttl: ttl,
      });
      // 清除error次数
      cache.delete(errorTimesKey);
      throw new LoginErrorException(`登录失败次数过多，请${leftMin}分钟后重试`, 0, userId);
    }
    const leftTimes = maxRetryTimes - errorTimes;
    if (leftTimes < 3) {
      throw new LoginErrorException(`登录失败(${errorMessage})，剩余尝试次数：${leftTimes}`, leftTimes, userId);
    }
    throw new LoginErrorException(errorMessage, leftTimes, userId);
  }

  async register(type: string, user: UserEntity, inviteCode?: string, withTx?: (tx: EntityManager) => Promise<void>) {
    const newUser = await this.userService.register(type, user, withTx);
    await this.recordUsernameRisk(newUser, "register");
    if (!inviteCode) {
      return newUser;
    }
    try {
      await this.inviteService.bindInvitee({}, { inviteeUserId: newUser.id, inviteCode });
    } catch (e) {
      logger.error("绑定邀请关系失败，不影响用户注册", e);
    }
    return newUser;
  }

  async loginBySmsCode(req: { mobile: string; phoneCode: string; smsCode: string; randomStr: string; inviteCode?: string }) {
    this.checkIsBlocked(req.mobile);

    const smsChecked = await this.codeService.checkSmsCode({
      mobile: req.mobile,
      phoneCode: req.phoneCode,
      smsCode: req.smsCode,
      throwError: false,
    });

    const { mobile, phoneCode } = req;
    if (!smsChecked) {
      this.addErrorTimes(mobile, "手机验证码错误");
    }
    let info = await this.userService.findOne({ phoneCode, mobile: mobile });
    if (info == null) {
      //用户不存在，注册
      const registerUser = {
        phoneCode,
        mobile,
        password: "",
      } as any;
      info = await this.register("mobile", registerUser, req.inviteCode);
    }
    this.clearCacheOnSuccess(mobile);
    return this.onLoginSuccess(info);
  }

  async loginByPassword(req: { username: string; password: string; phoneCode: string }, ctx?: any) {
    const publicSettings = await this.sysSettingsService.getPublicSettings();
    if (publicSettings.oauthOnly && process.uptime() >= PASSWORD_LOGIN_GRACE_PERIOD_SECONDS) {
      throw new CommonException(`当前站点仅允许第三方登录，如果需要使用密码登录，请在服务重启后的前10分钟内登录`);
    }

    try {
      this.checkIsBlocked(req.username);
    } catch (error) {
      await this.recordPasswordLoginFailure(this.resolveRequestIp(ctx));
      throw error;
    }
    const { username, password, phoneCode } = req;
    const info = await this.userService.findOne([
      { username: username },
      { email: username },
      {
        phoneCode,
        mobile: username,
      },
    ]);
    if (info == null) {
      await this.recordPasswordLoginFailure(this.resolveRequestIp(ctx));
      throw new CommonException("用户名或密码错误");
    }
    const right = await this.userService.checkPassword(password, info.password, info.passwordVersion);
    if (!right) {
      await this.recordPasswordLoginFailure(this.resolveRequestIp(ctx));
      this.addErrorTimes(username, "用户名或密码错误", info.id);
    }
    this.clearCacheOnSuccess(username);
    return this.onLoginSuccess(info);
  }

  private async recordPasswordLoginFailure(ip?: string | null) {
    const sourceIp = ip?.trim().toLowerCase();
    if (!sourceIp || isIP(sourceIp) === 0) {
      return;
    }

    const normalizedIp = normalizeMappedIp(sourceIp);
    const attemptKey = `login:password-bruteforce:attempts:${normalizedIp}`;
    const alertKey = `login:password-bruteforce:alert:${normalizedIp}`;
    let attemptCount: number;
    try {
      attemptCount = securityCache.increment(attemptKey, { ttl: PASSWORD_BRUTE_FORCE_WINDOW_MS });
      if (attemptCount < PASSWORD_BRUTE_FORCE_THRESHOLD || !securityCache.setIfAbsent(alertKey, true, { ttl: PASSWORD_BRUTE_FORCE_ALERT_COOLDOWN_MS })) {
        return;
      }
    } catch (error) {
      logger.error("累计登录密码错误次数失败", error);
      return;
    }

    try {
      await this.riskRecordService.add({
        type: "password-brute-force",
        level: "high",
        ip: normalizedIp,
        path: "/api/login",
        status: "alerted",
        detail: `该 IP 在 15 分钟内登录密码错误达到 ${PASSWORD_BRUTE_FORCE_THRESHOLD} 次，请核查后决定是否封禁。`,
      });
    } catch (error) {
      securityCache.delete(alertKey);
      logger.error("保存密码爆破风险记录失败", error);
      return;
    }

    try {
      const url = await this.notificationService.getBindUrl("#/sys/security/monitor");
      await this.adminNotificationService.send({
        logger,
        body: {
          title: "检测到密码爆破尝试",
          content: `同一来源 IP 在 15 分钟内累计 ${attemptCount} 次登录密码错误。\n来源 IP：${normalizedIp}\n请在安全监控中心核查风险记录，并决定是否封禁该 IP。`,
          url,
          notificationType: "password-brute-force",
        },
      });
    } catch (error) {
      logger.error("发送密码爆破安全提醒失败", error);
    }
  }

  private async recordUsernameRisk(user: UserEntity, action: "register" | "login") {
    // 注册和登录共用用户名特征规则，覆盖短信、OAuth 和多重认证登录入口。
    if (!user.username?.toLowerCase().includes("probe")) {
      return;
    }
    const actionName = action === "register" ? "注册" : "登录";
    const type = `suspicious-${action}`;
    const ip = this.resolveRequestIp(this.ctx) || "unknown";
    const detail = `用户「${user.username}」${actionName}，用户名包含风险特征 probe，请核实。`;
    try {
      await this.riskRecordService.add({
        type,
        level: "medium",
        userId: user.id,
        ip,
        path: this.ctx?.path,
        status: "alerted",
        detail,
      });
    } catch (error) {
      logger.error("保存用户名风险记录失败", error);
    }

    try {
      const url = await this.notificationService.getBindUrl("#/sys/security/monitor");
      await this.adminNotificationService.send({
        logger,
        body: {
          title: `检测到可疑用户${actionName}`,
          content: `${detail}\n风险等级：中风险\n用户ID：${user.id}\n来源IP：${ip}`,
          url,
          notificationType: type,
        },
      });
    } catch (error) {
      logger.error("发送用户名风险提醒失败", error);
    }
  }

  async checkTwoFactorEnabled(userId: number) {
    //检查是否开启多重认证
    if (!isPlus()) {
      return true;
    }

    const twoFactorSetting = await this.twoFactorService.getSetting(userId);

    const authenticatorSetting = twoFactorSetting.authenticator;
    if (authenticatorSetting.enabled && twoFactorSetting.loginEnabled !== false) {
      //要检查
      const randomKey = utils.id.simpleNanoId(12);
      securityCache.set(`login_2fa_code:${randomKey}`, userId, {
        ttl: 60 * 1000 * 2,
      });
      throw new Need2FAException("已开启多重认证，请在2分钟内输入OPT验证码", randomKey);
    }
  }

  async loginByTwoFactor(req: { loginId: string; verifyCode: string }) {
    //检查是否开启多重认证
    if (!isPlus()) {
      throw new Error("本功能需要开通Certd专业版");
    }
    const userId = securityCache.get(`login_2fa_code:${req.loginId}`);
    if (!userId) {
      throw new AuthException("已超时，请返回重新登录");
    }
    await this.twoFactorService.verifyAuthenticatorCode(userId, req.verifyCode);
    // 既有OTP流程同样存在重复使用风险：验证通过后原子消费会话，最多签发一次
    const consumedUserId = securityCache.take(`login_2fa_code:${req.loginId}`);
    if (consumedUserId == null || Number(consumedUserId) !== Number(userId)) {
      throw new AuthException("登录会话已失效，请返回重新登录");
    }

    const user = await this.userService.info(userId);
    if (!user) {
      throw new AuthException("用户不存在");
    }
    return this.generateToken(user);
  }

  private getTwoFactorLoginUserId(loginId: string): number {
    if (!loginId) {
      throw new AuthException("登录会话已失效，请返回重新登录");
    }
    const userId = securityCache.get(`login_2fa_code:${loginId}`);
    if (!userId) {
      throw new AuthException("已超时，请返回重新登录");
    }
    return Number(userId);
  }

  private async assertPasskeyLoginEnabled() {
    const settings = await this.sysSettingsService.getPublicSettings();
    if (settings.passkeyEnabled !== true) {
      throw new CommonException("当前站点未启用Passkey");
    }
  }

  /** 两步验证阶段：生成绑定当前登录用户的Passkey验证选项。 */
  async generateTwoFactorPasskeyOptions(loginId: string, ctx: any) {
    if (!isPlus()) {
      throw new CommonException("本功能需要开通Certd专业版");
    }
    await this.assertPasskeyLoginEnabled();
    const userId = this.getTwoFactorLoginUserId(loginId);
    this.assertPasskeyChallengeLimit("login2fa", ctx, userId);
    return await this.passkeyService.generateAuthenticationOptions(ctx, {
      userId,
      purpose: "login2fa",
      userVerification: "required",
    });
  }

  /** 两步验证阶段：使用绑定该登录用户的Passkey完成登录。 */
  async loginByTwoFactorPasskey(req: { loginId: string; credential: any; challenge: string }, ctx: any) {
    if (!isPlus()) {
      throw new CommonException("本功能需要开通Certd专业版");
    }
    await this.assertPasskeyLoginEnabled();
    const userId = this.getTwoFactorLoginUserId(req.loginId);
    return await this.withPasskeyFailureLimit("login2fa", ctx, userId, async () => {
      await this.passkeyService.verifyAuthenticationResponse(req.credential, req.challenge, ctx, {
        expectedUserId: userId,
        purpose: "login2fa",
        requireUserVerification: true,
      });
      // Passkey已验证：原子消费2FA会话，只有消费成功且userId一致才签发JWT。
      const consumedUserId = securityCache.take(`login_2fa_code:${req.loginId}`);
      if (consumedUserId == null || Number(consumedUserId) !== Number(userId)) {
        throw new AuthException("登录会话已失效，请返回重新登录");
      }
      const user = await this.userService.info(userId);
      if (!user) {
        throw new AuthException("用户不存在");
      }
      return this.generateToken(user);
    });
  }

  private async onLoginSuccess(info: UserEntity) {
    if (info.status === 0) {
      throw new CommonException("用户已被禁用");
    }
    await this.checkTwoFactorEnabled(info.id);
    return this.generateToken(info);
  }

  writeTokenCookie(ctx: any, token: { expire: any; token: any }) {
    ctx.cookies.set("certd_token", token.token, {
      maxAge: 1000 * token.expire,
    });
  }

  /**
   * 生成token
   * @param user 用户对象
   * @param roleIds
   */
  async generateToken(user: UserEntity) {
    if (user.status === 0) {
      throw new CommonException("用户已被禁用");
    }

    const roleIds = await this.roleService.getRoleIdsByUserId(user.id);
    const tokenInfo = {
      username: user.username,
      id: user.id,
      roles: roleIds,
    };
    const expire = this.jwt.expire;

    const setting = await this.sysSettingsService.getSetting<SysPrivateSettings>(SysPrivateSettings);
    const jwtSecret = setting.jwtKey;

    const token = jwt.sign(tokenInfo, jwtSecret, {
      expiresIn: expire,
    });

    await this.recordUsernameRisk(user, "login");

    return {
      token,
      expire,
      userId: user.id,
      username: user.username,
    };
  }

  async generateScopedAccessToken(user: { id: number; username: string; roles: number[] }, scoped: string[]) {
    const normalizedScopes = [...new Set((scoped || []).map(item => `${item || ""}`.trim()).filter(Boolean))];
    if (normalizedScopes.length === 0) {
      throw new CommonException("scoped不能为空");
    }
    const setting = await this.sysSettingsService.getSetting<SysPrivateSettings>(SysPrivateSettings);
    // 受限令牌短时效：不超过全局 jwt 过期时间，且上限 6 小时
    const expire = Math.min(this.jwt.expire, 6 * 60 * 60);
    const token = jwt.sign(
      {
        username: user.username,
        id: user.id,
        roles: user.roles,
        scoped: normalizedScopes,
      },
      setting.jwtKey,
      { expiresIn: expire }
    );

    return {
      token,
      expire,
      userId: user.id,
      username: user.username,
      scoped: normalizedScopes,
    };
  }

  async loginByOpenId(req: { openId: string; type: string }) {
    const { openId, type } = req;
    const oauthBound = await this.oauthBoundService.findOne({
      where: { openId, type },
    });
    if (oauthBound == null) {
      return null;
    }
    const info = await this.userService.findOne({ id: oauthBound.userId });
    if (info == null) {
      // 用户已被删除，删除此oauth绑定
      await this.oauthBoundService.delete([oauthBound.id]);
      return null;
    }
    return this.generateToken(info);
  }

  private getPasskeyClientKey(ctx: any) {
    const ip = this.resolveRequestIp(ctx);
    if (!ip) {
      throw new CommonException("无法识别客户端IP，已拒绝Passkey请求");
    }
    return ip;
  }

  private getPasskeyLimitKey(scope: string, ctx: any, userId?: number, identity?: string) {
    const userPart = userId != null ? `:${userId}` : "";
    const identityPart = identity ? `:${String(identity).slice(0, 128)}` : "";
    return `passkey_rate:${scope}:${this.getPasskeyClientKey(ctx)}${userPart}${identityPart}`;
  }

  private assertPasskeyChallengeLimit(scope: string, ctx: any, userId?: number) {
    const limitKey = this.getPasskeyLimitKey(`${scope}:challenge`, ctx, userId);
    const count = securityCache.increment(limitKey, { ttl: PASSKEY_CHALLENGE_WINDOW_MS });
    if (count > PASSKEY_CHALLENGE_LIMIT) {
      throw new CommonException("Passkey登录请求过于频繁，请稍后再试");
    }
  }

  private async withPasskeyFailureLimit<T>(scope: string, ctx: any, userId: number | undefined, action: () => Promise<T>, identity?: string): Promise<T> {
    const failKey = this.getPasskeyLimitKey(`${scope}:fail`, ctx, userId, identity);
    const ipFailKey = this.getPasskeyLimitKey(`${scope}:ipfail`, ctx);
    // 先原子占用尝试次数再执行验证，避免并发请求同时通过get检查后突破上限
    const ipAttempts = securityCache.increment(ipFailKey, { ttl: PASSKEY_LOGIN_FAIL_WINDOW_MS });
    if (ipAttempts > PASSKEY_IP_MAX_FAILURES) {
      throw new CommonException("Passkey尝试次数过多，请15分钟后再试");
    }
    const attempts = securityCache.increment(failKey, { ttl: PASSKEY_LOGIN_FAIL_WINDOW_MS });
    if (attempts > PASSKEY_LOGIN_MAX_FAILURES) {
      securityCache.decrement(ipFailKey);
      throw new CommonException("Passkey尝试次数过多，请15分钟后再试");
    }
    const result = await action();
    securityCache.delete(failKey);
    // IP总量桶按失败计：成功请求释放本次预占
    securityCache.decrement(ipFailKey);
    return result;
  }

  /** 主登录Passkey选项：站点关闭Passkey后必须整体拒绝，不能只靠前端隐藏入口。 */
  async generatePasskeyLoginOptions(ctx: any) {
    await this.assertPasskeyLoginEnabled();
    this.assertPasskeyChallengeLimit("login", ctx);
    return await this.passkeyService.generateAuthenticationOptions(ctx);
  }

  async loginByPasskey(req: { credential: any; challenge: string }, ctx: any) {
    await this.assertPasskeyLoginEnabled();
    return await this.withPasskeyFailureLimit("login", ctx, undefined, async () => {
      const { credential, challenge } = req;
      const user = await this.passkeyService.loginByPasskey(credential, challenge, ctx);
      return this.generateToken(user);
    }, req.credential?.id);
  }
}
