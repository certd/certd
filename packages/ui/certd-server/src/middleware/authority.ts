import { Init, Inject, MidwayWebRouterService, Provide, Scope, ScopeEnum } from "@midwayjs/core";
import { IMidwayKoaContext, IWebMiddleware, NextFunction } from "@midwayjs/koa";
import jwt from "jsonwebtoken";
import { Constants, isEnterprise, SysPrivateSettings, SysSettingsService } from "@certd/lib-server";
import { logger } from "@certd/basic";
import { AuthService } from "../modules/sys/authority/service/auth-service.js";
import { OpenKeyService } from "../modules/open/service/open-key-service.js";
import { RoleService } from "../modules/sys/authority/service/role-service.js";
import { UserService } from "../modules/sys/authority/service/user-service.js";

/**
 * 权限校验
 */
@Provide()
@Scope(ScopeEnum.Singleton)
export class AuthorityMiddleware implements IWebMiddleware {
  @Inject()
  webRouterService: MidwayWebRouterService;
  @Inject()
  authService: AuthService;
  @Inject()
  roleService: RoleService;
  @Inject()
  userService: UserService;
  @Inject()
  openKeyService: OpenKeyService;
  @Inject()
  sysSettingsService: SysSettingsService;

  secret: string;
  @Init()
  async init() {
    const setting: SysPrivateSettings = await this.sysSettingsService.getSetting(SysPrivateSettings);
    this.secret = setting.jwtKey;
  }

  resolve() {
    return async (ctx: IMidwayKoaContext, next: NextFunction) => {
      // 查询当前路由是否在路由表中注册
      const routeInfo = await this.webRouterService.getMatchedRouterInfo(ctx.path, ctx.method);
      if (routeInfo == null) {
        // 404
        await next();
        return;
      }
      ctx.auditRouteInfo = routeInfo;
      this.extractProjectId(ctx);
      let permission = routeInfo.description || "";
      permission = permission.trim().split(" ")[0];
      if (permission == null || permission === "") {
        ctx.status = 500;
        ctx.body = Constants.res.serverError("该路由未配置权限控制:" + ctx.path);
        return;
      }
      if (permission === Constants.per.guest) {
        await next();
        return;
      }

      const token = this.getTokenFromRequest(ctx);

      if (token) {
        try {
          ctx.user = jwt.verify(token, this.secret);
        } catch (err) {
          logger.error("token verify error: ", err);
          return this.notAuth(ctx);
        }
        const tokenUser = ctx.user as { id?: number };
        if (tokenUser?.id == null) {
          return this.notAuth(ctx);
        }
        const user = await this.userService.findOne({ id: tokenUser.id });
        if (!user || user.status === 0) {
          return this.notAuth(ctx, "用户不存在或已被禁用");
        }
        if (!this.isScopedTokenPathAllowed(ctx)) {
          return this.notScoped(ctx);
        }
      } else {
        if (permission === Constants.per.guestOptionalAuth) {
          await next();
          return;
        }
        //找找openKey
        const openKey = await this.doOpenHandler(ctx);
        if (openKey === undefined) {
          return;
        }
        if (openKey === null) {
          return this.notAuth(ctx);
        }
        if (permission === Constants.per.open) {
          await next();
          return;
        } else if (openKey.scope === "open") {
          return this.notAuth(ctx, "open key scope error，need user scope");
        }
      }

      if (permission === Constants.per.authOnly) {
        await next();
        return;
      }
      if (permission === Constants.per.guestOptionalAuth) {
        await next();
        return;
      }

      const pass = await this.authService.checkPermission(ctx, permission);
      if (!pass) {
        logger.info("not permission: ", ctx.req.url);
        ctx.status = 200;
        ctx.body = Constants.res.permission;
        return;
      }
      await next();
    };
  }

  private notAuth(ctx: IMidwayKoaContext, message?: string) {
    ctx.status = 401;
    ctx.body = Constants.res.auth;
    if (message) {
      // @ts-ignore
      ctx.body.message = message;
    }
    return;
  }

  private notScoped(ctx: IMidwayKoaContext) {
    ctx.status = 403;
    ctx.body = Constants.res.permission;
    return;
  }

  private isScopedTokenPathAllowed(ctx: IMidwayKoaContext) {
    const user = ctx.user as { scoped?: unknown } | undefined;
    if (!user || !("scoped" in user)) {
      return true;
    }
    if (!Array.isArray(user.scoped) || user.scoped.length === 0) {
      return false;
    }

    const requestPath = ctx.path.replace(/^\/+|\/+$/g, "");
    return user.scoped.some(scope => {
      if (typeof scope !== "string") {
        return false;
      }
      const normalizedScope = scope.trim().replace(/^\/+|\/+$/g, "");
      if (!/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(normalizedScope)) {
        return false;
      }
      const scopedPrefix = `api/scoped/${normalizedScope}`;
      return requestPath === scopedPrefix || requestPath.startsWith(`${scopedPrefix}/`);
    });
  }

  private extractProjectId(ctx: IMidwayKoaContext) {
    const headerVal = ctx.headers["project-id"] as string;
    const queryVal = (ctx.request as any)?.query?.projectId;
    const bodyVal = (ctx.request as any)?.body?.projectId;
    const raw = headerVal || queryVal || bodyVal;
    if (raw != null && raw !== "") {
      ctx.projectId = parseInt(String(raw), 10) || 0;
    }
  }

  private getTokenFromRequest(ctx: IMidwayKoaContext) {
    let token = ctx.get("Authorization") || "";
    token = token.replace("Bearer ", "").trim();
    if (token) {
      return token;
    }

    const cookie = ctx.headers.cookie;
    if (cookie) {
      const items = cookie.split(";");
      for (const item of items) {
        if (!item || !item.trim()) {
          continue;
        }
        const [key, value] = item.split("=");
        if (key.trim() === "certd_token") {
          return value.trim();
        }
      }
    }

    return (ctx.query.token as string) || "";
  }

  async doOpenHandler(ctx: IMidwayKoaContext) {
    //开放接口
    const openKey = ctx.get("x-certd-token") || "";
    if (!openKey) {
      return null;
    }
    //校验 openKey
    const openKeyRes = await this.openKeyService.verifyOpenKey(openKey);
    let roles = [];
    if (isEnterprise()) {
      const projectId = openKeyRes.projectId;
      if (projectId == null || !Number.isSafeInteger(projectId) || projectId <= 0) {
        throw new Error("密钥未绑定有效项目");
      }
      const body = ctx.request?.body as { projectId?: unknown } | undefined;
      const requestedProjectIds: unknown[] = [
        ctx.headers["project-id"],
        ctx.request?.query?.projectId,
        body?.projectId,
      ];
      for (const value of requestedProjectIds) {
        if (value === undefined) {
          continue;
        }
        if (typeof value === "string" && /^[0-9]+$/.test(value) && Number(value) === projectId) {
          continue;
        }
        if (value === projectId) {
          continue;
        }
        this.notScoped(ctx);
        return undefined;
      }
      ctx.projectId = projectId;
      roles = [3];
    } else {
      if (openKeyRes.projectId != null) {
        throw new Error("对不起，您无权进行此操作");
      }
      roles = await this.roleService.getRoleIdsByUserId(openKeyRes.userId);
    }
    ctx.user = { id: openKeyRes.userId, roles, projectId: openKeyRes.projectId };
    ctx.openKey = openKeyRes;
    return openKeyRes;
  }
}
