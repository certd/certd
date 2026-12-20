import assert from "node:assert/strict";
import { RestoreMaintenanceMiddleware } from "./restore-maintenance.js";
import { enterRestoreMaintenance, leaveRestoreMaintenance, restoreMaintenance } from "../modules/db/backup/maintenance.js";

describe("RestoreMaintenanceMiddleware", () => {
  function createCtx(path: string, method = "POST") {
    return { path, method, status: 200, body: null } as any;
  }

  it("维护期间拦截非恢复API请求并允许恢复接口继续", async () => {
    leaveRestoreMaintenance();
    let nextCalls = 0;
    const middleware = new RestoreMaintenanceMiddleware();
    const handler = middleware.resolve();
    await enterRestoreMaintenance();
    try {
      const blockedCtx = createCtx("/api/pi/pipeline/save");
      await handler(blockedCtx, async () => {
        nextCalls++;
      });
      assert.equal(blockedCtx.status, 503);
      assert.match(blockedCtx.body.message, /数据库恢复维护/);
      assert.equal(nextCalls, 0);

      const restoreCtx = createCtx("/api/sys/settings/db-backup/restore");
      await handler(restoreCtx, async () => {
        nextCalls++;
      });
      assert.equal(restoreCtx.status, 200);
      assert.equal(nextCalls, 1);
    } finally {
      leaveRestoreMaintenance();
    }
  });

  it("非维护期间跟踪写请求并等待恢复进入", async () => {
    leaveRestoreMaintenance();
    const middleware = new RestoreMaintenanceMiddleware();
    const handler = middleware.resolve();
    let releaseNext: (() => void) | null = null;
    const pending = handler(createCtx("/api/basic/file/upload"), () => {
      return new Promise<void>(resolve => {
        releaseNext = resolve;
      });
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    let entered = false;
    const entering = enterRestoreMaintenance(2000).then(() => {
      entered = true;
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(entered, false);
    (releaseNext as (() => void) | null)?.();
    await pending;
    await entering;
    assert.equal(entered, true);
    leaveRestoreMaintenance();
  });

  it("严重故障保护状态下仅放行登录、基础接口和数据库备份恢复接口", async () => {
    leaveRestoreMaintenance();
    const middleware = new RestoreMaintenanceMiddleware();
    const handler = middleware.resolve();
    restoreMaintenance.enterCriticalFailure("自动回滚失败");
    try {
      const blockedCtx = createCtx("/api/pi/pipeline/save");
      await handler(blockedCtx, async () => {
        throw new Error("不应继续执行");
      });
      assert.equal(blockedCtx.status, 503);
      assert.match(blockedCtx.body.message, /写入保护状态/);

      let allowedCalls = 0;
      for (const allowedPath of ["/api/login", "/api/basic/file/upload", "/api/sys/settings/db-backup/restore"]) {
        const ctx = createCtx(allowedPath);
        await handler(ctx, async () => {
          allowedCalls++;
        });
        assert.equal(ctx.status, 200, `${allowedPath} 应被放行`);
      }
      assert.equal(allowedCalls, 3);
    } finally {
      restoreMaintenance.clearCriticalFailure();
      leaveRestoreMaintenance();
    }
  });
});
