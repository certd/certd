import path from "node:path";
import { Provide } from "@midwayjs/core";
import { IMidwayKoaContext, IWebMiddleware, NextFunction } from "@midwayjs/koa";
import { restoreMaintenance } from "../modules/db/backup/maintenance.js";

const RESTORE_PATH_PATTERN = /\/api\/sys\/settings\/db-backup\/restore\/?$/;
const CRITICAL_ALLOWED_PATH_PATTERN = /\/api\/(?:login|loginByPasskey|loginByTwoFactor|captcha|oauth\/|basic\/|sys\/settings\/db-backup\/)/;

function isApiPath(path: string) {
  return path === "/api" || path.startsWith("/api/") || path.includes("/api/");
}

function isWriteMethod(method: string) {
  const upper = String(method || "").toUpperCase();
  return upper !== "GET" && upper !== "HEAD" && upper !== "OPTIONS";
}

@Provide()
export class RestoreMaintenanceMiddleware implements IWebMiddleware {
  private criticalStateLoaded = false;

  private ensureCriticalStateLoaded() {
    if (this.criticalStateLoaded) {
      return;
    }
    this.criticalStateLoaded = true;
    restoreMaintenance.loadPersistedCriticalFailure(path.resolve(process.cwd(), "data", ".db-restore-critical.json"));
  }

  resolve() {
    this.ensureCriticalStateLoaded();
    return async (ctx: IMidwayKoaContext, next: NextFunction) => {
      const requestPath = String(ctx.path || "");
      if (!isApiPath(requestPath)) {
        await next();
        return;
      }
      const isRestoreRequest = RESTORE_PATH_PATTERN.test(requestPath);
      const criticalReason = restoreMaintenance.getCriticalReason();
      if (criticalReason) {
        const allowed = isRestoreRequest || CRITICAL_ALLOWED_PATH_PATTERN.test(requestPath);
        if (!allowed) {
          ctx.status = 503;
          ctx.body = {
            code: 503,
            message: `数据库恢复出现严重异常，系统已进入写入保护状态，请管理员人工检查并恢复后再继续：${criticalReason}`,
          };
          return;
        }
      } else if (restoreMaintenance.isActive() && !isRestoreRequest) {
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
