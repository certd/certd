import fs from "node:fs";
import path from "node:path";
import { logger } from "@certd/basic";

class RestoreMaintenanceState {
  private active = false;
  private activeHttpWrites = 0;
  private activeBackgroundTasks = 0;
  private waiters: Array<() => void> = [];
  private enterListeners = new Set<() => void>();
  private leaveListeners = new Set<() => void>();
  private criticalReason: string | null = null;
  private criticalMarkerPath: string | null = null;

  isActive() {
    return this.active;
  }

  getCriticalReason() {
    return this.criticalReason;
  }

  enterCriticalFailure(reason: string, markerPath?: string) {
    const wasActive = this.active;
    this.active = true;
    this.criticalReason = reason;
    if (markerPath) {
      this.criticalMarkerPath = markerPath;
      try {
        fs.mkdirSync(path.dirname(markerPath), { recursive: true });
        fs.writeFileSync(markerPath, JSON.stringify({ reason, updatedAt: new Date().toISOString() }), { mode: 0o600 });
      } catch (e) {
        logger.error(`[db-backup] 写入恢复故障保护标记失败：${markerPath}`, e);
      }
    }
    if (!wasActive) {
      this.notifyEnterListeners();
    }
    logger.error(`[db-backup] 数据库恢复进入故障保护状态：${reason}`);
  }

  clearCriticalFailure(markerPath?: string) {
    const target = markerPath || this.criticalMarkerPath;
    this.criticalReason = null;
    this.criticalMarkerPath = null;
    if (target) {
      try {
        fs.rmSync(target, { force: true });
      } catch (e) {
        logger.warn(`[db-backup] 清理恢复故障保护标记失败：${target}`, e);
      }
    }
  }

  loadPersistedCriticalFailure(markerPath: string) {
    if (this.criticalReason) {
      return;
    }
    try {
      if (!fs.existsSync(markerPath)) {
        return;
      }
      const raw = fs.readFileSync(markerPath, "utf8");
      let reason = "检测到未完成的数据库恢复保护标记，需要人工检查数据库和上传目录后处理";
      try {
        const parsed = JSON.parse(raw);
        if (parsed?.reason) {
          reason = String(parsed.reason);
        }
      } catch (e) {
        // use default reason
      }
      const wasActive = this.active;
      this.active = true;
      this.criticalReason = reason;
      this.criticalMarkerPath = markerPath;
      if (!wasActive) {
        this.notifyEnterListeners();
      }
      logger.error(`[db-backup] 已恢复数据库恢复故障保护状态：${reason}`);
    } catch (e) {
      logger.error(`[db-backup] 读取恢复故障保护标记失败：${markerPath}`, e);
    }
  }

  getActiveCounts() {
    return {
      httpWrites: this.activeHttpWrites,
      backgroundTasks: this.activeBackgroundTasks,
    };
  }

  private notifyEnterListeners() {
    for (const listener of Array.from(this.enterListeners)) {
      try {
        listener();
      } catch (e) {
        logger.error("[db-backup] 维护态进入回调执行失败", e);
      }
    }
  }

  private notifyWaiters() {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  beginHttpWriteRequest() {
    this.activeHttpWrites++;
  }

  endHttpWriteRequest() {
    this.activeHttpWrites = Math.max(0, this.activeHttpWrites - 1);
    this.notifyWaiters();
  }

  beginBackgroundTask() {
    this.activeBackgroundTasks++;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.activeBackgroundTasks = Math.max(0, this.activeBackgroundTasks - 1);
      this.notifyWaiters();
    };
  }

  private exitRestoreState() {
    if (!this.active) {
      return;
    }
    this.active = false;
    this.criticalReason = null;
    this.notifyWaiters();
    for (const listener of Array.from(this.leaveListeners)) {
      try {
        listener();
      } catch (e) {
        logger.error("[db-backup] 维护态退出回调执行失败", e);
      }
    }
    logger.info("[db-backup] 已退出数据库恢复维护态");
  }

  async enterRestore(timeoutMs = 30 * 1000) {
    let criticalRetry = false;
    let entering = false;
    if (this.active) {
      if (!this.criticalReason) {
        throw new Error("已有数据库恢复任务正在执行");
      }
      criticalRetry = true;
    } else {
      this.active = true;
      entering = true;
    }
    if (entering) {
      this.notifyEnterListeners();
    }
    const deadline = Date.now() + timeoutMs;
    while (this.activeHttpWrites > 0 || this.activeBackgroundTasks > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const counts = this.getActiveCounts();
        if (!criticalRetry) {
          this.exitRestoreState();
        }
        throw new Error(
          `仍有业务写请求或后台任务正在执行（请求:${counts.httpWrites}，后台任务:${counts.backgroundTasks}），请等待任务结束后再执行数据库恢复`
        );
      }
      await new Promise<void>(resolve => {
        let settled = false;
        const done = () => {
          if (settled) {
            return;
          }
          settled = true;
          resolve();
        };
        const timer = setTimeout(done, Math.min(remaining, 1000));
        this.waiters.push(() => {
          clearTimeout(timer);
          done();
        });
      });
    }
    logger.info(criticalRetry ? "[db-backup] 正在故障保护状态下重试数据库恢复" : "[db-backup] 已进入数据库恢复维护态");
  }

  onEnterRestore(listener: () => void) {
    this.enterListeners.add(listener);
    return () => {
      this.enterListeners.delete(listener);
    };
  }

  onLeaveRestore(listener: () => void) {
    this.leaveListeners.add(listener);
    return () => {
      this.leaveListeners.delete(listener);
    };
  }

  leaveRestore() {
    this.exitRestoreState();
  }
}

export const restoreMaintenance = new RestoreMaintenanceState();

export function isRestoreMaintenanceActive() {
  return restoreMaintenance.isActive();
}

export function beginRestoreBackgroundTask() {
  return restoreMaintenance.beginBackgroundTask();
}

export function enterRestoreMaintenance(timeoutMs?: number) {
  return restoreMaintenance.enterRestore(timeoutMs);
}

export function leaveRestoreMaintenance() {
  restoreMaintenance.leaveRestore();
}

export function onRestoreMaintenanceEnter(listener: () => void) {
  return restoreMaintenance.onEnterRestore(listener);
}

export function onRestoreMaintenanceLeave(listener: () => void) {
  return restoreMaintenance.onLeaveRestore(listener);
}
