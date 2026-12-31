import { ref } from "vue";
import type { Router } from "vue-router";

export const RESTORE_STATUS_PATH = "/restore-status";
export const RESTORE_TASK_STORAGE_KEY = "certd.databaseRestoreTaskId";
export const restoreSubmitting = ref(false);
export const databaseRestoring = ref(false);

let statusRequest: Promise<boolean> | undefined;

export function refreshDatabaseRestoreStatus() {
  if (!statusRequest) {
    // 请求层会间接引用路由，等路由注册完成后再加载。
    statusRequest = import("/@/views/sys/backup/api")
      .then(({ GetDbRestoreStatus }) => GetDbRestoreStatus())
      .then(({ running }) => {
        databaseRestoring.value = running;
        return running;
      })
      .finally(() => {
        statusRequest = undefined;
      });
  }
  return statusRequest;
}

export function setupRestoreGuard(router: Router) {
  router.beforeEach(async (to, from) => {
    if (to.path === RESTORE_STATUS_PATH) {
      return true;
    }
    if (restoreSubmitting.value) {
      return false;
    }
    try {
      await refreshDatabaseRestoreStatus();
    } catch {
      if (from.path === RESTORE_STATUS_PATH) {
        return false;
      }
      return { path: RESTORE_STATUS_PATH, replace: true };
    }
    if (restoreSubmitting.value) {
      return false;
    }
    if (databaseRestoring.value) {
      if (from.path === RESTORE_STATUS_PATH) {
        return false;
      }
      return { path: RESTORE_STATUS_PATH, replace: true };
    }
    return true;
  });
}
