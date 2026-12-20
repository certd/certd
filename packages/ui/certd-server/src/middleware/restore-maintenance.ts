import { Provide } from "@midwayjs/core";
import { IMidwayKoaContext, IWebMiddleware, NextFunction } from "@midwayjs/koa";
import { restoreMaintenance } from "../modules/db/backup/maintenance.js";

const RESTORE_PATH_PATTERN = /\/api\/sys\/settings\/db-backup\/restore\/?$/;

function isApiPath(path: string) {
  return path === "/api" || path.startsWith("/api/") || path.includes("/api/");
}

function isWriteMethod(method: string) {
  const upper = String(method || "").toUpperCase();
  return upper !== "GET" && upper !== "HEAD" && upper !== "OPTIONS";
}

@Provide()
export class RestoreMaintenanceMiddleware implements IWebMiddleware {
  resolve() {
    return async (ctx: IMidwayKoaContext, next: NextFunction) => {
      const path = String(ctx.path || "");
      if (!isApiPath(path)) {
        await next();
        return;
      }
      const isRestoreRequest = RESTORE_PATH_PATTERN.test(path);
      if (restoreMaintenance.isActive() && !isRestoreRequest) {
        ctx.status = 503;
        ctx.body = {
          code: 503,
          message: "系统正在进行数据库恢复维护，请稍后重试",
        };
        return;
      }
      const tracked = !isRestoreRequest && isWriteMethod(ctx.method);
      if (tracked) {
        restoreMaintenance.beginHttpWriteRequest();
      }
      try {
        await next();
      } finally {
        if (tracked) {
          restoreMaintenance.endHttpWriteRequest();
        }
      }
    };
  }
}
