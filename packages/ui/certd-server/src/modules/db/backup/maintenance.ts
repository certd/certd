import { logger } from "@certd/basic";

class RestoreMaintenanceState {
  private active = false;
  private activeHttpWrites = 0;
  private activeBackgroundTasks = 0;
  private waiters: Array<() => void> = [];
  private leaveListeners = new Set<() => void>();

  isActive() {
    return this.active;
  }

  getActiveCounts() {
    return {
      httpWrites: this.activeHttpWrites,
      backgroundTasks: this.activeBackgroundTasks,
    };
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
    if (this.active) {
      throw new Error("已有数据库恢复任务正在执行");
    }
    this.active = true;
    const deadline = Date.now() + timeoutMs;
    while (this.activeHttpWrites > 0 || this.activeBackgroundTasks > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const counts = this.getActiveCounts();
        this.exitRestoreState();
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
    logger.info("[db-backup] 已进入数据库恢复维护态");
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

export function onRestoreMaintenanceLeave(listener: () => void) {
  return restoreMaintenance.onLeaveRestore(listener);
}
