import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { DataSource } from "typeorm";
import { UserRoleEntity } from "../entity/user-role.js";
import { UserEntity } from "../entity/user.js";
import { UserService } from "./user-service.js";

describe("UserService.page 角色筛选", () => {
  let database: DataSource;
  let service: UserService;

  beforeEach(async () => {
    database = new DataSource({
      type: "better-sqlite3",
      driver: Database,
      database: ":memory:",
      entities: [UserEntity, UserRoleEntity],
      synchronize: true,
    });
    await database.initialize();
    service = new UserService();
    service.repository = database.getRepository(UserEntity);
    await service.repository.insert([
      { id: 1, username: "alice", password: "test", passwordVersion: 2, status: 1 },
      { id: 2, username: "bob", password: "test", passwordVersion: 2, status: 0 },
      { id: 3, username: "carol", password: "test", passwordVersion: 2, status: 1 },
    ]);
    await database.getRepository(UserRoleEntity).insert([
      { userId: 1, roleId: 2 },
      { userId: 1, roleId: 3 },
      { userId: 2, roleId: 2 },
    ]);
  });

  afterEach(async () => {
    await database.destroy();
  });

  it("按角色筛选后分页并统计总数", async () => {
    const query = { roleId: 2 };
    const result = await service.page({ query, page: { offset: 1, limit: 1 } });
    assert.deepEqual(
      result.records.map(user => user.id),
      [1]
    );
    assert.equal(result.total, 2);
  });

  it("将角色与其他用户条件组合", async () => {
    const query = { roleId: 2, status: 1 };
    const result = await service.page({ query, page: { offset: 0, limit: 20 } });
    assert.deepEqual(
      result.records.map(user => user.id),
      [1]
    );
    assert.equal(result.total, 1);
  });

  it("角色没有匹配用户时返回空页", async () => {
    const query = { roleId: 99 };
    const result = await service.page({ query, page: { offset: 0, limit: 20 } });
    assert.deepEqual(result.records, []);
    assert.equal(result.total, 0);
  });

  it("省略角色时包含未分配角色的用户", async () => {
    const result = await service.page({ query: { status: 1 }, page: { offset: 0, limit: 20 } });
    assert.deepEqual(
      result.records.map(user => user.id),
      [3, 1]
    );
    assert.equal(result.total, 2);
  });

  it("拒绝无效角色 ID", async () => {
    await assert.rejects(service.page({ query: { roleId: 0 }, page: { offset: 0, limit: 20 } }), /角色 ID 必须为正整数/);
  });
});

describe("UserService.forgotPassword", () => {
  const validRequest = {
    type: "mobile" as const,
    input: "13900000009",
    phoneCode: "86",
    validateCode: "314159",
    password: "new-password",
    confirmPassword: "new-password",
  };

  const invalidFields: Record<string, unknown>[] = [
    ...[undefined, null, "", " ", 123, {}, []].map(input => ({ input })),
    ...[undefined, null, "", " ", 86, {}, "86:13900000009"].map(phoneCode => ({ phoneCode })),
    ...[undefined, null, "", " ", 123, {}].map(validateCode => ({ validateCode })),
    ...[undefined, null, "", " ", 123, {}].map(password => ({ password, confirmPassword: password })),
    ...[undefined, null, "", " ", 123, {}].map(confirmPassword => ({ confirmPassword })),
    ...[undefined, null, "", " ", 123, {}].map(type => ({ type })),
    { type: "username" },
    { type: "email", input: "invalid-email" },
    { input: "139:00000009" },
    { confirmPassword: "different-password" },
  ];

  for (const fields of invalidFields) {
    it(`非法找回参数在查询及改密前被拒绝 ${JSON.stringify(fields)}`, async () => {
      const service = new UserService();
      let queried = false;
      let reset = false;
      service.findOne = async () => {
        queried = true;
        return { id: 1 } as UserEntity;
      };
      service.resetPassword = async () => {
        reset = true;
      };
      const request = { ...validRequest, ...fields } as unknown as Parameters<UserService["forgotPassword"]>[0];
      await assert.rejects(service.forgotPassword(request));
      assert.equal(queried, false);
      assert.equal(reset, false);
    });
  }

  it("邮箱找回仅按已校验的邮箱查询", async () => {
    const service = new UserService();
    service.findOne = async query => {
      assert.deepEqual(query, { email: "user@example.com" });
      return { id: 17 } as UserEntity;
    };
    let resetUserId: number | undefined;
    service.resetPassword = async id => {
      resetUserId = id;
    };
    await service.forgotPassword({ ...validRequest, type: "email", input: "user@example.com" });
    assert.equal(resetUserId, 17);
  });

  it("区号不匹配时不会重置其他账号", async () => {
    const database = await new DataSource({
      type: "better-sqlite3",
      driver: Database,
      database: ":memory:",
      entities: [UserEntity],
      synchronize: true,
    }).initialize();
    try {
      const service = new UserService();
      service.repository = database.getRepository(UserEntity);
      await service.repository.insert({ id: 1, username: "admin", password: "unchanged", passwordVersion: 2, mobile: validRequest.input, phoneCode: "1" });
      let reset = false;
      service.resetPassword = async () => {
        reset = true;
      };
      await assert.rejects(service.forgotPassword(validRequest), /用户不存在/);
      assert.equal(reset, false);
      assert.equal((await service.repository.findOneByOrFail({ id: 1 })).password, "unchanged");
    } finally {
      await database.destroy();
    }
  });

  it("finds mobile accounts by phone code and number", async () => {
    const service = new UserService();
    let findQuery: Record<string, unknown> | undefined;
    let resetUserId: number | undefined;
    service.findOne = async query => {
      findQuery = query;
      return { id: 17 } as UserEntity;
    };
    service.resetPassword = async userId => {
      resetUserId = userId;
    };

    await service.forgotPassword({
      type: "mobile",
      input: "5551234",
      phoneCode: "1",
      validateCode: "unused-by-service",
      password: "new-password",
      confirmPassword: "new-password",
    });

    assert.deepEqual(findQuery, { mobile: "5551234", phoneCode: "1" });
    assert.equal(resetUserId, 17);
  });
});
