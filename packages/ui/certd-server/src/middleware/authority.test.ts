/// <reference types="mocha" />
/// <reference types="node" />

import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { Constants } from "@certd/lib-server";
import esmock from "esmock";
import { AuthorityMiddleware } from "./authority.js";
import { ProjectService } from "../modules/sys/enterprise/service/project-service.js";

describe("企业 OpenKey 项目绑定", () => {
  async function authenticate(scope: "open" | "user", headers = {}, query = {}, body = {}) {
    const { AuthorityMiddleware: EnterpriseAuthorityMiddleware } = await esmock("./authority.js", {
      "@certd/lib-server": { isEnterprise: () => true },
    });
    const middleware: AuthorityMiddleware = new EnterpriseAuthorityMiddleware();
    const permission = scope === "open" ? Constants.per.open : Constants.per.authOnly;
    middleware.webRouterService = {
      async getMatchedRouterInfo() {
        return { description: permission };
      },
    } as unknown as AuthorityMiddleware["webRouterService"];
    middleware.openKeyService = {
      async verifyOpenKey() {
        return {
          userId: Constants.enterpriseUserId,
          projectId: 10,
          keyId: "test-key",
          keySecret: "test-secret",
          encrypt: false,
          scope,
          returnCertPassword: false,
        };
      },
    } as unknown as AuthorityMiddleware["openKeyService"];
    const ctx = createCtx();
    ctx.headers = headers;
    ctx.request = { query, body };
    ctx.get = (name: string) => (name === "x-certd-token" ? "test-token" : "");
    let allowed = false;
    await middleware.resolve()(ctx, async () => {
      allowed = true;
    });
    return { ctx, allowed };
  }

  for (const scope of ["open", "user"] as const) {
    it(`${scope} scope 使用密钥项目作为默认项目`, async () => {
      const { ctx, allowed } = await authenticate(scope);
      assert.equal(allowed, true);
      assert.equal(ctx.projectId, 10);
    });

    it(`${scope} scope 拒绝与密钥项目冲突的参数`, async () => {
      const { ctx, allowed } = await authenticate(scope, { "project-id": "10" }, { projectId: "10" }, { projectId: 20 });
      assert.equal(allowed, false);
      assert.equal(ctx.status, 403);
    });
  }

  it("拒绝包含非数字后缀的项目 ID", async () => {
    const { allowed } = await authenticate("user", { "project-id": "10a" });
    assert.equal(allowed, false);
  });

  it("拒绝业务代码通过关联记录选中的其他项目", async () => {
    const { ctx } = await authenticate("user", { "project-id": "10" });
    const projectService = Object.assign(new ProjectService(), { ctx });
    await assert.rejects(() => projectService.checkWritePermission({ userId: Constants.enterpriseUserId, projectId: 20 }));
  });
});

function createMiddleware(permission: string) {
  const middleware = new AuthorityMiddleware();
  middleware.secret = "test-secret";
  middleware.webRouterService = {
    async getMatchedRouterInfo() {
      return { description: permission, summary: "测试路由" };
    },
  } as any;
  middleware.userService = {
    async findOne() {
      return { id: 1, status: 1 };
    },
  } as any;
  return middleware;
}

function createCtx(token?: string) {
  return {
    path: "/api/basic/file/download",
    method: "GET",
    query: token ? { token } : {},
    headers: {},
    get() {
      return "";
    },
  } as any;
}

describe("AuthorityMiddleware guestOptionalAuth", () => {
  it("continues without user when token is not provided", async () => {
    const middleware = createMiddleware(Constants.per.guestOptionalAuth);
    const ctx = createCtx();
    let called = false;

    await middleware.resolve()(ctx, async () => {
      called = true;
    });

    assert.equal(called, true);
    assert.equal(ctx.user, undefined);
    assert.equal(ctx.auditRouteInfo.summary, "测试路由");
  });

  it("sets user when token is provided", async () => {
    const middleware = createMiddleware(Constants.per.guestOptionalAuth);
    const token = jwt.sign({ id: 1, roles: [1] }, middleware.secret);
    const ctx = createCtx(token);

    await middleware.resolve()(ctx, async () => {});

    assert.equal(ctx.user.id, 1);
    assert.deepEqual(ctx.user.roles, [1]);
  });
});

describe("AuthorityMiddleware token user", () => {
  it("rejects a token whose user does not exist", async () => {
    const middleware = createMiddleware(Constants.per.authOnly);
    middleware.userService.findOne = (async () => null) as any;
    const token = jwt.sign({ id: 1, roles: [1] }, middleware.secret);
    const ctx = createCtx(token);

    await middleware.resolve()(ctx, async () => {});

    assert.equal(ctx.status, 401);
  });

  it("rejects a token whose user is disabled", async () => {
    const middleware = createMiddleware(Constants.per.authOnly);
    middleware.userService.findOne = (async () => ({ id: 1, status: 0 })) as any;
    const token = jwt.sign({ id: 1, roles: [1] }, middleware.secret);
    const ctx = createCtx(token);

    await middleware.resolve()(ctx, async () => {});

    assert.equal(ctx.status, 401);
  });
});

describe("AuthorityMiddleware scoped token", () => {
  it("rejects a scoped token outside its API prefix", async () => {
    const middleware = createMiddleware(Constants.per.authOnly);
    const ctx = createCtx();
    ctx.path = "/api/sys/plugin/find";
    const token = jwt.sign({ id: 1, roles: [1], scoped: ["sys/ai"] }, middleware.secret);
    ctx.get = (name: string) => (name === "Authorization" ? `Bearer ${token}` : "");
    let called = false;

    await middleware.resolve()(ctx, async () => {
      called = true;
    });

    assert.equal(called, false);
    assert.equal(ctx.status, 403);
  });

  it("allows a scoped token within its API prefix", async () => {
    const middleware = createMiddleware(Constants.per.authOnly);
    const ctx = createCtx();
    ctx.path = "/api/scoped/sys/ai/plugin/find";
    const token = jwt.sign({ id: 1, roles: [1], scoped: ["sys/ai"] }, middleware.secret);
    ctx.get = (name: string) => (name === "Authorization" ? `Bearer ${token}` : "");
    let called = false;

    await middleware.resolve()(ctx, async () => {
      called = true;
    });

    assert.equal(called, true);
  });
});
