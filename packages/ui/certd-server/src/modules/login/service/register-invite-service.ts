import crypto from "node:crypto";
import { Inject, Provide, Scope, ScopeEnum } from "@midwayjs/core";
import { InjectEntityModel } from "@midwayjs/typeorm";
import { EntityManager, MoreThan, Repository } from "typeorm";
import { BaseService, EncryptService } from "@certd/lib-server";
import { RegisterInviteEntity } from "../entity/register-invite.js";

export type RegisterMode = "closed" | "invite" | "open";

/** 兼容旧数据：未设置 registerMode 时按 registerEnabled 派生。 */
export function resolveRegisterMode(pub: { registerMode?: string; registerEnabled?: boolean } | null | undefined): RegisterMode {
  const mode = pub?.registerMode;
  if (mode === "closed" || mode === "invite" || mode === "open") {
    return mode;
  }
  if (pub?.registerEnabled === false) {
    return "closed";
  }
  return "open";
}

const DEFAULT_EXPIRES_DAYS = 3;
const MAX_EXPIRES_DAYS = 30;
const MAX_USES = 1000000;
const DAY_MS = 86400000;

@Provide()
@Scope(ScopeEnum.Request, { allowDowngrade: true })
export class RegisterInviteService extends BaseService<RegisterInviteEntity> {
  @InjectEntityModel(RegisterInviteEntity)
  repository: Repository<RegisterInviteEntity>;

  @Inject()
  encryptService: EncryptService;

  //@ts-ignore
  getRepository() {
    return this.repository;
  }

  private static readonly rateBuckets = new Map<string, { windowStart: number; count: number }>();
  private static readonly RATE_WINDOW_MS = 60 * 1000;
  private static readonly RATE_MAX = { register: 7, status: 30 } as const;

  /**
   * 按来源IP固定窗口限流，防止暴力枚举邀请token。
   * 错误token同样计数；超限统一抛“未开放注册”，避免暴露具体原因。
   */
  assertRateLimit(ip: string, kind: "register" | "status" = "register") {
    const key = `${kind}:${String(ip || "unknown")}`;
    const max = RegisterInviteService.RATE_MAX[kind];
    const now = Date.now();
    // 惰性清理：桶数量较多时顺带移除已过窗口的旧记录，避免长期累积
    if (RegisterInviteService.rateBuckets.size > 500) {
      for (const [k, v] of RegisterInviteService.rateBuckets) {
        if (now - v.windowStart >= RegisterInviteService.RATE_WINDOW_MS) {
          RegisterInviteService.rateBuckets.delete(k);
        }
      }
    }
    const bucket = RegisterInviteService.rateBuckets.get(key);
    if (!bucket || now - bucket.windowStart >= RegisterInviteService.RATE_WINDOW_MS) {
      RegisterInviteService.rateBuckets.set(key, { windowStart: now, count: 1 });
      return;
    }
    bucket.count += 1;
    if (bucket.count > max) {
      throw new Error("未开放注册");
    }
  }

  static resetRateLimitForTest() {
    RegisterInviteService.rateBuckets.clear();
  }

  hashToken(token: string) {
    return crypto.createHash("sha256").update(String(token)).digest("hex");
  }

  private normalizeDays(input?: number) {
    const n = Number(input);
    if (!Number.isFinite(n) || n <= 0) {
      return DEFAULT_EXPIRES_DAYS;
    }
    return Math.min(MAX_EXPIRES_DAYS, Math.max(1, Math.floor(n)));
  }

  private normalizeMaxUses(input?: number, unlimited?: boolean) {
    if (unlimited) {
      return 0;
    }
    const n = Number(input);
    if (!Number.isFinite(n) || n <= 0) {
      return 1;
    }
    return Math.min(MAX_USES, Math.floor(n));
  }

  private getUseCount(item: Pick<RegisterInviteEntity, "useCount" | "usedTime" | "maxUses">) {
    if (item.maxUses == null) {
      return item.usedTime != null ? 1 : 0;
    }
    return Math.max(0, Number(item.useCount || 0));
  }

  private isUsable(item: Pick<RegisterInviteEntity, "useCount" | "usedTime" | "maxUses" | "disabled" | "expiresTime">) {
    if (item.disabled || Number(item.expiresTime) <= Date.now()) {
      return false;
    }
    const count = this.getUseCount(item);
    const maxUses = item.maxUses == null ? null : Number(item.maxUses);
    return maxUses == null ? item.usedTime == null : maxUses === 0 || count < maxUses;
  }

  private buildInviteLink(token: string) {
    return `/#/register?inviteToken=${encodeURIComponent(token)}`;
  }

  private async ensureEncryptor() {
    if (!this.encryptService) {
      return false;
    }
    if (!this.encryptService.encryptor) {
      await this.encryptService.doInit();
    }
    return !!this.encryptService.encryptor;
  }

  /** 生成邀请。token 哈希用于校验，加密值用于新链接在首次使用前复制。 */
  async create(req: { createdBy: number; expiresDays?: number; remark?: string; maxUses?: number; unlimited?: boolean }) {
    const canEncrypt = await this.ensureEncryptor();
    const days = this.normalizeDays(req.expiresDays);
    const maxUses = this.normalizeMaxUses(req.maxUses, req.unlimited);
    const token = crypto.randomBytes(32).toString("base64url");
    const entity = this.repository.create({
      tokenHash: this.hashToken(token),
      tokenEncrypted: canEncrypt ? this.encryptService.encrypt(token) : null,
      createdBy: req.createdBy,
      expiresTime: Date.now() + days * DAY_MS,
      usedTime: null,
      usedUserId: null,
      usedUserName: null,
      maxUses,
      useCount: 0,
      disabled: false,
      disabledTime: null,
      remark: req.remark || "",
    });
    const saved = await this.repository.save(entity);
    return {
      id: saved.id,
      token,
      expiresTime: Number(saved.expiresTime),
      expiresDays: days,
      maxUses,
    };
  }

  /** 注册页判断是否展示表单；无效/过期/已用 token 返回 null，调用方按“未开放注册”处理。 */
  async findUsableByToken(token: string) {
    const text = String(token || "").trim();
    if (!text) {
      return null;
    }
    const bean = await this.repository.findOne({
      where: {
        tokenHash: this.hashToken(text),
        disabled: false,
        expiresTime: MoreThan(Date.now()),
      },
    });
    return bean && this.isUsable(bean) ? bean : null;
  }

  /**
   * 在注册事务内原子消费：条件 UPDATE 只有允许的次数能成功，避免并发注册绕过使用次数限制。
   * 返回 false 表示不存在、已过期、已禁用或已达到次数限制。
   */
  async consume(req: { token: string; usedUserId: number; usedUserName: string; manager?: EntityManager }) {
    const tokenHash = this.hashToken(req.token);
    const repository = req.manager ? req.manager.getRepository(RegisterInviteEntity) : this.repository;
    const result = await repository
      .createQueryBuilder()
      .update()
      .set({
        usedTime: Date.now(),
        usedUserId: req.usedUserId,
        usedUserName: req.usedUserName,
        useCount: () => "COALESCE(use_count, 0) + 1",
      })
      .where("token_hash = :tokenHash", { tokenHash })
      .andWhere("disabled = :disabled", { disabled: false })
      .andWhere("expires_time > :now", { now: Date.now() })
      .andWhere("((max_uses IS NULL AND used_time IS NULL AND COALESCE(use_count, 0) = 0) OR max_uses = 0 OR COALESCE(use_count, 0) < max_uses)")
      .execute();
    return (result.affected || 0) > 0;
  }

  /** 禁用仍可使用且未过期的邀请链接：条件 UPDATE 原子生效，禁用后立即无法用于注册。 */
  async disable(id: number) {
    const result = await this.repository
      .createQueryBuilder()
      .update()
      .set({ disabled: true, disabledTime: Date.now() })
      .where("id = :id", { id })
      .andWhere("disabled = :disabled", { disabled: false })
      .andWhere("expires_time > :now", { now: Date.now() })
      .andWhere("((max_uses IS NULL AND used_time IS NULL) OR max_uses = 0 OR COALESCE(use_count, 0) < max_uses)")
      .execute();
    return (result.affected || 0) > 0;
  }

  /** 失效所有未使用的邀请链接（切换到开放注册时调用）：批量禁用，立即失效并从列表隐藏。 */
  async invalidateUnused() {
    const result = await this.repository
      .createQueryBuilder()
      .update()
      .set({ disabled: true, disabledTime: Date.now() })
      .where("((max_uses IS NULL AND used_time IS NULL) OR max_uses = 0 OR COALESCE(use_count, 0) < max_uses)")
      .andWhere("disabled = :disabled", { disabled: false })
      .execute();
    return result.affected || 0;
  }

  private static lastCleanupAt = 0;

  static resetCleanupForTest() {
    RegisterInviteService.lastCleanupAt = 0;
  }

  /**
   * 惰性清理：删除“未使用且（已过期或已禁用）”的邀请链接。
   * 仅在打开注册页（状态查询）时触发，并用 60s 节流避免频繁写库。
   */
  async cleanupInvalid() {
    const now = Date.now();
    if (now - RegisterInviteService.lastCleanupAt < 60 * 1000) {
      return 0;
    }
    RegisterInviteService.lastCleanupAt = now;
    const result = await this.repository.createQueryBuilder().delete().where("used_time IS NULL").andWhere("(expires_time <= :now OR disabled = :disabled)", { now, disabled: true }).execute();
    return result.affected || 0;
  }

  /** 更新备注（业务信息，不影响校验）。 */
  async updateRemark(req: { id: number; remark?: string }) {
    const result = await this.repository.update({ id: req.id } as any, { remark: String(req.remark || "") } as any);
    return (result.affected || 0) > 0;
  }

  /** 管理列表：隐藏“已过期且未使用”的链接；已使用保留用于审计（含最近注册用户）。 */
  async listInvites() {
    const canDecrypt = await this.ensureEncryptor();
    const now = Date.now();
    const rows = await this.repository.find({ order: { createTime: "DESC" } });
    return rows
      .filter(item => item.usedTime != null || (!item.disabled && Number(item.expiresTime) > now))
      .map(item => ({
        id: item.id,
        createTime: item.createTime,
        expiresTime: Number(item.expiresTime),
        usedTime: item.usedTime != null ? Number(item.usedTime) : null,
        usedUserId: item.usedUserId ?? null,
        usedUserName: item.usedUserName || null,
        maxUses: item.maxUses == null ? 1 : Number(item.maxUses),
        useCount: this.getUseCount(item),
        status: this.getUseCount(item) > 0 ? "used" : "active",
        remark: item.remark || "",
        inviteLink: this.isUsable(item) && item.tokenEncrypted && canDecrypt ? this.buildInviteLink(this.encryptService.decrypt(item.tokenEncrypted)) : null,
      }));
  }
}
