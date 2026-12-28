import assert from "node:assert/strict";
import { RegisterInviteService, resolveRegisterMode } from "./register-invite-service.js";

declare const describe: any;
declare const it: any;
declare const beforeEach: any;

function createService() {
  const service = new RegisterInviteService();
  return service;
}

describe("RegisterInviteService", () => {
  beforeEach(() => RegisterInviteService.resetRateLimitForTest());

  it("生成邀请只保存哈希，明文token仅返回一次", async () => {
    const service = createService();
    const saved: any[] = [];
    (service as any).repository = {
      create: (e: any) => e,
      save: async (e: any) => {
        saved.push(e);
        return { ...e, id: 1 };
      },
    };
    const res = await service.create({ createdBy: 7, expiresDays: 5 });
    assert.ok(res.token.length >= 32);
    assert.equal(saved[0].tokenHash, service.hashToken(res.token));
    assert.equal(saved[0].tokenHash.includes(res.token), false, "数据库不应保存明文token");
    assert.equal(saved[0].createdBy, 7);
    assert.ok(saved[0].expiresTime > Date.now());
  });

  it("有效期默认3天并裁剪到1-30天", async () => {
    const service = createService();
    const days: number[] = [];
    (service as any).repository = {
      create: (e: any) => e,
      save: async (e: any) => {
        days.push((e.expiresTime - Date.now()) / 86400000);
        return { ...e, id: 1 };
      },
    };
    assert.equal((await service.create({ createdBy: 1 })).expiresDays, 3);
    assert.equal((await service.create({ createdBy: 1, expiresDays: 0 })).expiresDays, 3);
    assert.equal((await service.create({ createdBy: 1, expiresDays: 100 })).expiresDays, 30);
    assert.ok(days.every(d => d > 0 && d <= 30.1));
  });

  it("新邀请保存使用次数配置和可复制的加密token", async () => {
    const service = createService();
    const saved: any[] = [];
    (service as any).encryptService = {
      encryptor: {},
      encrypt: (token: string) => `encrypted:${token}`,
    };
    (service as any).repository = {
      create: (e: any) => e,
      save: async (e: any) => {
        saved.push(e);
        return { ...e, id: 1 };
      },
    };
    const result = await service.create({ createdBy: 7, maxUses: 5 });
    assert.equal(saved[0].maxUses, 5);
    assert.equal(saved[0].useCount, 0);
    assert.equal(saved[0].tokenEncrypted, `encrypted:${result.token}`);

    const unlimited = await service.create({ createdBy: 7, unlimited: true });
    assert.equal(unlimited.maxUses, 0);
    assert.equal(saved[1].maxUses, 0);
  });

  it("findUsableByToken 按哈希查询，空token直接返回null", async () => {
    const service = createService();
    let captured: any;
    (service as any).repository = {
      findOne: async (args: any) => {
        captured = args.where;
        return { id: 1 };
      },
    };
    assert.equal(await service.findUsableByToken(""), null);
    const bean = await service.findUsableByToken("token-abc");
    assert.ok(bean);
    assert.equal(captured.tokenHash, service.hashToken("token-abc"));
    assert.equal(captured.disabled, false, "禁用的链接必须不可用");
  });

  it("consume 使用条件UPDATE原子领取（未使用且未过期）", async () => {
    const service = createService();
    const conditions: string[] = [];
    let setValues: any;
    (service as any).repository = {
      createQueryBuilder() {
        return {
          update() {
            return this;
          },
          set(values: any) {
            setValues = values;
            return this;
          },
          where(sql: string) {
            conditions.push(sql);
            return this;
          },
          andWhere(sql: string) {
            conditions.push(sql);
            return this;
          },
          async execute() {
            return { affected: 1 };
          },
        };
      },
    };
    const ok = await service.consume({ token: "abc", usedUserId: 9, usedUserName: "alice" });
    assert.equal(ok, true);
    assert.ok(conditions.some(c => /token_hash = :tokenHash/.test(c)));
    assert.ok(conditions.some(c => /used_time IS NULL/.test(c)));
    assert.ok(conditions.some(c => /disabled = :disabled/.test(c)));
    assert.ok(conditions.some(c => /expires_time > :now/.test(c)));
    assert.equal(setValues.usedUserId, 9);
    assert.equal(setValues.usedUserName, "alice");
    assert.ok(setValues.usedTime > 0);
    assert.equal(typeof setValues.useCount, "function");
    assert.ok(conditions.some(c => /max_uses/.test(c)));
  });

  it("多次邀请在达到上限前仍可用，无限邀请不受次数限制", async () => {
    const service = createService();
    let row: any = { id: 1, disabled: false, expiresTime: Date.now() + 10000, maxUses: 2, useCount: 1, usedTime: Date.now() - 1000 };
    (service as any).repository = {
      findOne: async () => row,
    };
    assert.ok(await service.findUsableByToken("multi"));
    row = { ...row, useCount: 2 };
    assert.equal(await service.findUsableByToken("multi"), null);
    row = { ...row, maxUses: 0 };
    assert.ok(await service.findUsableByToken("multi"));
  });

  it("consume 在已被领取时返回false", async () => {
    const service = createService();
    (service as any).repository = {
      createQueryBuilder() {
        return {
          update() {
            return this;
          },
          set() {
            return this;
          },
          where() {
            return this;
          },
          andWhere() {
            return this;
          },
          async execute() {
            return { affected: 0 };
          },
        };
      },
    };
    assert.equal(await service.consume({ token: "abc", usedUserId: 1, usedUserName: "x" }), false);
  });

  it("列表隐藏已过期且未使用的链接，保留已使用与有效链接", async () => {
    const service = createService();
    const now = Date.now();
    (service as any).repository = {
      find: async () => [
        { id: 1, expiresTime: now - 1000, usedTime: null },
        { id: 2, expiresTime: now - 1000, usedTime: now - 500, usedUserName: "bob" },
        { id: 3, expiresTime: now + 100000, usedTime: null, disabled: false },
        { id: 4, expiresTime: now + 100000, usedTime: null, disabled: true },
      ],
    };
    const list = await service.listInvites();
    assert.deepEqual(
      list.map(item => item.id),
      [2, 3]
    );
    assert.equal(list[0].status, "used");
    assert.equal(list[0].usedUserName, "bob");
    assert.equal(list[1].status, "active");
  });

  it("列表为达到次数上限前的邀请提供复制链接，并记录最近注册用户", async () => {
    const service = createService();
    (service as any).encryptService = {
      encryptor: {},
      decrypt: (value: string) => value.replace("encrypted:", ""),
    };
    const now = Date.now();
    (service as any).repository = {
      find: async () => [
        { id: 1, expiresTime: now + 100000, maxUses: 0, useCount: 0, usedTime: null, tokenEncrypted: "encrypted:token-a", disabled: false },
        { id: 2, expiresTime: now + 100000, maxUses: 3, useCount: 2, usedTime: now - 500, usedUserName: "last-user", tokenEncrypted: "encrypted:token-b", disabled: false },
        { id: 3, expiresTime: now + 100000, maxUses: 3, useCount: 3, usedTime: now - 400, usedUserName: "last-user-at-limit", tokenEncrypted: "encrypted:token-c", disabled: false },
      ],
    };
    const list = await service.listInvites();
    assert.equal(list[0].inviteLink, "/#/register?inviteToken=token-a");
    assert.equal(list[1].inviteLink, "/#/register?inviteToken=token-b");
    assert.equal(list[1].useCount, 2);
    assert.equal(list[1].usedUserName, "last-user");
    assert.equal(list[2].inviteLink, null);
  });

  it("disable 使用条件UPDATE原子禁用未使用链接", async () => {
    const service = createService();
    const conditions: string[] = [];
    let setValues: any;
    (service as any).repository = {
      createQueryBuilder() {
        return {
          update() {
            return this;
          },
          set(values: any) {
            setValues = values;
            return this;
          },
          where(sql: string) {
            conditions.push(sql);
            return this;
          },
          andWhere(sql: string) {
            conditions.push(sql);
            return this;
          },
          async execute() {
            return { affected: 1 };
          },
        };
      },
    };
    assert.equal(await service.disable(5), true);
    assert.ok(conditions.some(c => /used_time IS NULL/.test(c)));
    assert.ok(conditions.some(c => /disabled = :disabled/.test(c)));
    assert.ok(
      conditions.some(c => /expires_time > :now/.test(c)),
      "已过期的不允许禁用"
    );
    assert.equal(setValues.disabled, true);
    assert.ok(setValues.disabledTime > 0);
  });

  it("invalidateUnused 失效所有未使用邀请（切换到开放注册）", async () => {
    const service = createService();
    const conditions: string[] = [];
    let setValues: any;
    (service as any).repository = {
      createQueryBuilder() {
        return {
          update() {
            return this;
          },
          set(values: any) {
            setValues = values;
            return this;
          },
          where(sql: string) {
            conditions.push(sql);
            return this;
          },
          andWhere(sql: string) {
            conditions.push(sql);
            return this;
          },
          async execute() {
            return { affected: 3 };
          },
        };
      },
    };
    assert.equal(await service.invalidateUnused(), 3);
    assert.ok(conditions.some(c => /used_time IS NULL/.test(c)));
    assert.ok(conditions.some(c => /disabled = :disabled/.test(c)));
    assert.equal(setValues.disabled, true);
    assert.ok(setValues.disabledTime > 0);
  });

  it("cleanupInvalid 惰性清理过期/禁用未使用链接并60s节流", async () => {
    const service = createService();
    RegisterInviteService.resetCleanupForTest();
    const sql: string[] = [];
    (service as any).repository = {
      createQueryBuilder() {
        return {
          delete() {
            return this;
          },
          where(s: string) {
            sql.push(s);
            return this;
          },
          andWhere(s: string) {
            sql.push(s);
            return this;
          },
          async execute() {
            return { affected: 2 };
          },
        };
      },
    };
    assert.equal(await service.cleanupInvalid(), 2);
    assert.equal(await service.cleanupInvalid(), 0, "60s 内应节流");
    assert.ok(sql.some(s => /used_time IS NULL/.test(s)));
    assert.ok(sql.some(s => /expires_time <= :now OR disabled = :disabled/.test(s)));
  });

  it("按IP限流：注册7次/分钟，状态30次/分钟，错误token也计数", () => {
    const service = createService();
    for (let i = 0; i < 7; i++) {
      assert.doesNotThrow(() => service.assertRateLimit("1.2.3.4", "register"));
    }
    assert.throws(() => service.assertRateLimit("1.2.3.4", "register"), /未开放注册/);
    // 不同维度独立计数
    assert.doesNotThrow(() => service.assertRateLimit("1.2.3.4", "status"));
    // 其他IP不受影响
    assert.doesNotThrow(() => service.assertRateLimit("5.6.7.8", "register"));
  });
});

describe("resolveRegisterMode", () => {
  it("显式模式优先，否则按 registerEnabled 派生", () => {
    assert.equal(resolveRegisterMode({ registerMode: "invite", registerEnabled: true }), "invite");
    assert.equal(resolveRegisterMode({ registerEnabled: true }), "open");
    assert.equal(resolveRegisterMode({ registerEnabled: false }), "closed");
    assert.equal(resolveRegisterMode({}), "open");
  });
});
