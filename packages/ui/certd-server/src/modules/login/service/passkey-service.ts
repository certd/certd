import { logger, securityCache } from "@certd/basic";
import { AuthException, BaseService, SysInstallInfo, SysSettingsService, SysSiteInfo } from "@certd/lib-server";
import { isComm } from "@certd/plus-core";
import { Inject, Provide, Scope, ScopeEnum } from "@midwayjs/core";
import { InjectEntityModel } from "@midwayjs/typeorm";
import { IsNull, Repository } from "typeorm";
import { UserService } from "../../sys/authority/service/user-service.js";
import { PasskeyEntity } from "../entity/passkey.js";

const PASSKEY_UNUSED_TTL_MS = 30 * 24 * 60 * 60 * 1000;

@Provide()
@Scope(ScopeEnum.Request, { allowDowngrade: true })
export class PasskeyService extends BaseService<PasskeyEntity> {
  @Inject()
  userService: UserService;

  @InjectEntityModel(PasskeyEntity)
  repository: Repository<PasskeyEntity>;

  @Inject()
  sysSettingsService: SysSettingsService;

  getRepository(): Repository<PasskeyEntity> {
    return this.repository;
  }

  private parseTimestamp(value: any): number | null {
    if (value == null || value === "") {
      return null;
    }
    let time: number;
    if (value instanceof Date) {
      time = value.getTime();
    } else {
      const numeric = Number(value);
      if (Number.isFinite(numeric)) {
        time = numeric;
      } else {
        time = new Date(value).getTime();
      }
    }
    if (!Number.isFinite(time) || time <= 0) {
      return null;
    }
    // 未来时间视为异常，避免错误数据让Passkey永久绕过自动停用
    if (time > Date.now() + 5 * 60 * 1000) {
      return null;
    }
    return time;
  }

  /** 活跃时间只取生命周期字段，不使用普通updateTime，避免普通更新刷新活跃时间。 */
  private resolveLastActiveAt(passkey: any): number | null {
    const candidates = [passkey.lastActiveAt, passkey.lastUsedAt, passkey.registeredAt, passkey.createTime];
    for (const item of candidates) {
      const time = this.parseTimestamp(item);
      if (time != null) {
        return time;
      }
    }
    return null;
  }

  private isUnusedTooLong(passkey: any): boolean {
    const last = this.resolveLastActiveAt(passkey);
    // 时间字段全部无效时fail-closed，按未使用超期处理
    if (last == null) {
      return true;
    }
    return Date.now() - last > PASSKEY_UNUSED_TTL_MS;
  }

  private parseTransports(value: string | null | undefined): string[] | undefined {
    if (!value) {
      return undefined;
    }
    try {
      const parsed = JSON.parse(value);
      if (!Array.isArray(parsed)) {
        return undefined;
      }
      const transports = parsed.filter((item: any) => typeof item === "string");
      return transports.length > 0 ? transports : undefined;
    } catch {
      return undefined;
    }
  }

  private async isUnusedDisableEnabled() {
    const settings: any = await this.sysSettingsService.getPublicSettings();
    return settings?.passkeyUnusedDisableEnabled === true;
  }

  /** 30天未使用的Passkey自动停用；默认关闭，需管理员独立开启；开启后需TOTP 2FA重新激活。 */
  async autoDisableExpiredPasskeys(userId: number) {
    if (!(await this.isUnusedDisableEnabled())) {
      return;
    }
    const list = await this.find({ where: { userId, disabled: false } });
    const candidates = list.filter(item => this.isUnusedTooLong(item));
    // 条件更新：仅当记录仍停用可写且生命周期时间未被并发认证/激活推进时才停用
    for (const item of candidates) {
      const where: any = { id: item.id, disabled: false };
      // 使用原始值做并发条件：非法字符串也要能命中并停用，不能因Number转换失败跳过
      where.lastActiveAt = item.lastActiveAt == null ? IsNull() : item.lastActiveAt;
      await this.repository.update(where, { disabled: true, updateTime: new Date() } as any);
    }
  }

  async getRpInfo(ctx: any) {
    let rpName = "Certd";
    if (isComm()) {
      const siteInfo = await this.sysSettingsService.getSetting<SysSiteInfo>(SysSiteInfo);
      rpName = siteInfo.title || rpName;
    }

    // 优先使用站点绑定的固定地址，避免Host/Origin被请求头改写导致rpId漂移
    const installInfo = await this.sysSettingsService.getSetting<SysInstallInfo>(SysInstallInfo).catch(() => null);
    if (installInfo?.bindUrl) {
      try {
        const bind = new URL(installInfo.bindUrl);
        return {
          rpName,
          rpId: bind.hostname,
          origin: bind.origin,
        };
      } catch {
        // 绑定地址异常时回退请求来源，避免登录完全不可用
      }
    }

    const origin = ctx.headers.origin || ctx.origin;
    const rpId = origin ? new URL(origin).hostname : ctx.hostname;

    return {
      rpName,
      rpId,
      origin,
    };
  }
  async generateRegistrationOptions(userId: number, username: string, remoteIp: string, ctx: any) {
    const { generateRegistrationOptions } = await import("@simplewebauthn/server");
    const user = await this.userService.info(userId);

    const { rpName, rpId } = await this.getRpInfo(ctx);
    const existingPasskeys = await this.find({
      select: ["passkeyId", "transports"],
      where: { userId },
    });
    const excludeCredentials = existingPasskeys.map(item => {
      const descriptor: any = {
        id: item.passkeyId,
        type: "public-key",
      };
      const transports = this.parseTransports(item.transports);
      if (transports) {
        descriptor.transports = transports;
      }
      return descriptor;
    });

    const options = await generateRegistrationOptions({
      rpName: rpName,
      rpID: rpId,
      userID: new TextEncoder().encode(userId + ""),
      userName: username,
      userDisplayName: user.nickName || username,
      timeout: 60000,
      attestationType: "none",
      excludeCredentials,
      preferredAuthenticatorType: "localDevice",
      authenticatorSelection: {
        userVerification: "required",
        // 主登录使用可发现凭证，服务端策略必须与前端/登录流程一致
        residentKey: "required",
        requireResidentKey: true,
      },
    });
    logger.info(`[passkey] 生成注册选项 userId=${userId} rpId=${rpId}`);
    securityCache.set(`passkey:registration:${options.challenge}`, userId, {
      ttl: 5 * 60 * 1000,
    });

    return {
      ...options,
    };
  }

  async verifyRegistrationResponse(userId: number, response: any, challenge: string, ctx: any) {
    const storedUserId = securityCache.get(`passkey:registration:${challenge}`);
    if (!storedUserId) {
      throw new AuthException("注册验证已过期，请重新发起");
    }
    if (storedUserId !== userId) {
      throw new AuthException("注册验证失败");
    }
    const consumedUserId = securityCache.take(`passkey:registration:${challenge}`);
    if (consumedUserId == null || consumedUserId !== userId) {
      throw new AuthException("注册验证已过期，请重新发起");
    }

    const { rpId, origin } = await this.getRpInfo(ctx);
    const { verifyRegistrationResponse } = await import("@simplewebauthn/server");

    let verification: any = null;
    const verifyReq = {
      response,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpId,
      requireUserVerification: true,
    };
    try {
      verification = await verifyRegistrationResponse(verifyReq);
    } catch (error) {
      logger.error(`[passkey] 注册验证失败 userId=${userId} credentialId=${response?.id || "-"} error=${error?.name || "Error"} message=${error?.message || error}`);
      throw new AuthException(`注册验证失败:${error?.message || error}`);
    }
    if (!verification.verified) {
      throw new AuthException("注册验证失败");
    }

    // challenge已在上方原子take消费
    return {
      credentialId: verification.registrationInfo.credential.id,
      credentialPublicKey: verification.registrationInfo.credential.publicKey,
      counter: verification.registrationInfo.credential.counter,
      transports: verification.registrationInfo.credential.transports,
    };
  }

  async generateAuthenticationOptions(
    ctx: any,
    opts: {
      userId?: number;
      purpose?: string;
      userVerification?: "required" | "preferred" | "discouraged";
    } = {}
  ) {
    const purpose = opts.purpose ?? "login";
    const allowCredentials: any[] = [];
    if (opts.userId != null) {
      await this.autoDisableExpiredPasskeys(opts.userId);
      const passkeys = await this.find({
        select: ["passkeyId", "transports"],
        where: { userId: opts.userId, disabled: false },
      });
      for (const passkey of passkeys) {
        const credential: any = { id: passkey.passkeyId, type: "public-key" };
        const transports = this.parseTransports(passkey.transports);
        if (transports) {
          credential.transports = transports;
        }
        allowCredentials.push(credential);
      }
    }

    if (purpose === "secretAccess" && allowCredentials.length === 0) {
      throw new Error("当前账号没有可用 Passkey（未注册或已停用），请先在个人中心使用TOTP验证重新激活");
    }

    const { rpId } = await this.getRpInfo(ctx);
    const { generateAuthenticationOptions } = await import("@simplewebauthn/server");
    const options = await generateAuthenticationOptions({
      rpID: rpId,
      timeout: 60000,
      allowCredentials,
      userVerification: opts.userVerification ?? "required", //'required' | 'preferred' | 'discouraged';
    });

    // challenge 必须绑定用户和用途，并一次性使用，防止跨场景重放；
    // key中带用途，配合分区限制隔离登录/2FA/查看密钥等场景的容量耗尽影响
    securityCache.set(
      `passkey:authentication:${purpose}:${options.challenge}`,
      {
        userId: opts.userId ?? null,
        purpose,
      },
      {
        ttl: 2 * 60 * 1000,
      }
    );

    return {
      ...options,
    };
  }

  async verifyAuthenticationResponse(
    credential: any,
    challenge: string,
    ctx: any,
    opts: {
      expectedUserId?: number;
      purpose?: string;
      requireUserVerification?: boolean;
    } = {}
  ) {
    const purpose = opts.purpose ?? "login";
    const challengeKey = `passkey:authentication:${purpose}:${challenge}`;
    const challengeData = securityCache.get(challengeKey);
    if (!challengeData) {
      throw new AuthException("Passkey验证已过期，请重试");
    }
    if (challengeData.purpose !== purpose) {
      throw new AuthException("Passkey验证场景不匹配");
    }
    if (opts.expectedUserId != null && challengeData.userId !== opts.expectedUserId) {
      throw new AuthException("Passkey验证用户不匹配");
    }
    // 校验绑定关系后原子take：同一challenge在同一进程内最多被一个请求消费（不依赖先GET后DELETE）
    // securityCache为进程内安全状态存储；多实例部署不共享，需共享缓存提供GETDEL/Lua等跨进程原子消费
    const consumed = securityCache.take(challengeKey);
    if (!consumed) {
      throw new AuthException("Passkey验证已过期，请重试");
    }
    if (consumed.purpose !== purpose || consumed.userId !== challengeData.userId) {
      throw new AuthException("Passkey验证场景或用户不匹配");
    }
    const passkey = await this.repository.findOne({
      where: {
        passkeyId: credential.id,
      },
    });

    if (!passkey) {
      throw new AuthException("Passkey不存在");
    }
    if (opts.expectedUserId != null && passkey.userId !== opts.expectedUserId) {
      throw new AuthException("Passkey不属于当前用户");
    }
    if (passkey.disabled) {
      throw new AuthException("Passkey已停用，请先通过TOTP 2FA验证重新激活");
    }
    if ((await this.isUnusedDisableEnabled()) && this.isUnusedTooLong(passkey)) {
      const where: any = { id: passkey.id, disabled: false };
      where.lastActiveAt = passkey.lastActiveAt == null ? IsNull() : passkey.lastActiveAt;
      await this.repository.update(where, { disabled: true, updateTime: new Date() } as any);
      throw new AuthException("Passkey超过30天未使用已自动停用，请先通过TOTP 2FA验证重新激活");
    }

    const { rpId, origin } = await this.getRpInfo(ctx);

    if (passkey.rpId && passkey.rpId !== rpId) {
      throw new AuthException(`当前站点域名(${rpId})与Passkey注册域名(${passkey.rpId})不一致，请在${passkey.rpId}域名下使用该Passkey登录`);
    }

    const expectedRPID = passkey.rpId || rpId;
    const { verifyAuthenticationResponse } = await import("@simplewebauthn/server");

    const verification = await verifyAuthenticationResponse({
      response: credential,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID,
      requireUserVerification: opts.requireUserVerification ?? true,
      credential: {
        id: passkey.passkeyId,
        publicKey: new Uint8Array(Buffer.from(passkey.publicKey, "base64")),
        counter: passkey.counter,
        transports: this.parseTransports(passkey.transports) as any,
      },
    });

    if (!verification.verified) {
      throw new AuthException("认证验证失败");
    }

    await this.markAuthenticationSuccess(passkey, verification.authenticationInfo.newCounter, rpId);

    return {
      credentialId: verification.authenticationInfo.credentialID,
      counter: verification.authenticationInfo.newCounter,
      userId: passkey.userId,
    };
  }

  /** 认证成功的字段级条件更新：不覆盖disabled，且并发停用后fail-closed。 */
  private async markAuthenticationSuccess(passkey: PasskeyEntity, counter: number, rpId: string) {
    const now = Date.now();
    const update: any = {
      lastUsedAt: now,
      lastActiveAt: now,
      counter,
      updateTime: new Date(),
    };
    if (!passkey.rpId) {
      update.rpId = rpId;
    }
    const where: any = { id: passkey.id, disabled: false };
    // 并发认证时用读取到的counter做条件，防止较低counter覆盖较高counter
    if (passkey.counter != null) {
      where.counter = passkey.counter;
    }
    const updated = await this.repository.update(where, update);
    if (!updated.affected) {
      throw new AuthException("Passkey已停用或认证状态已变化，本次认证已取消");
    }
  }

  async registerPasskey(userId: number, response: any, challenge: string, deviceName: string, ctx: any) {
    const verification = await this.verifyRegistrationResponse(userId, response, challenge, ctx);

    const rpInfo = await this.getRpInfo(ctx);
    const existing = await this.repository.findOne({ where: { passkeyId: verification.credentialId } });
    if (existing) {
      throw new AuthException("该Passkey已注册，请勿重复绑定");
    }
    const now = Date.now();
    try {
      await this.add({
        userId,
        passkeyId: verification.credentialId,
        publicKey: Buffer.from(verification.credentialPublicKey).toString("base64"),
        counter: verification.counter,
        deviceName,
        transports: verification.transports?.length ? JSON.stringify(verification.transports) : null,
        rpId: rpInfo.rpId,
        registeredAt: now,
        lastActiveAt: now,
        disabled: false,
      });
    } catch (e: any) {
      // 并发注册同一credential由唯一索引兜底，不留下不完整记录
      if (/UNIQUE|duplicate|unique constraint/i.test(String(e?.message || ""))) {
        throw new AuthException("该Passkey已注册，请勿重复绑定");
      }
      throw e;
    }

    return { success: true };
  }

  /** TOTP验证通过后重新激活已停用Passkey。 */
  async reactivatePasskey(userId: number, passkeyId: number) {
    const updated = await this.repository.update({ id: passkeyId, userId, disabled: true }, { disabled: false, lastActiveAt: Date.now(), updateTime: new Date() } as any);
    if (!updated.affected) {
      throw new AuthException("Passkey不存在或当前状态不可激活");
    }
    return { success: true };
  }

  async loginByPasskey(credential: any, challenge: string, ctx: any) {
    const verification = await this.verifyAuthenticationResponse(credential, challenge, ctx);
    // verifyAuthenticationResponse已做字段级条件更新，避免这里用旧实体覆盖disabled/lastActiveAt
    const user = await this.userService.info(verification.userId);
    return user;
  }
}
