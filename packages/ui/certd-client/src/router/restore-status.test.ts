import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import { GetDbRestoreStatus } from "/@/views/sys/backup/api";
import { databaseRestoring, RESTORE_STATUS_PATH, restoreSubmitting, setupRestoreGuard } from "./restore-status";

vi.mock("/@/views/sys/backup/api", () => ({ GetDbRestoreStatus: vi.fn() }));

function createTestRouter() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: ["/sys/backup", "/cert/pipeline", RESTORE_STATUS_PATH].map(path => ({ path, component: {} })),
  });
  setupRestoreGuard(router);
  return router;
}

describe("数据库恢复路由守卫", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    databaseRestoring.value = false;
    restoreSubmitting.value = false;
  });

  it("恢复期间将直接访问重定向到进度页，查询临时失败时保持锁定，结束后放行", async () => {
    const router = createTestRouter();
    vi.mocked(GetDbRestoreStatus).mockResolvedValue({ running: true });
    await router.push("/cert/pipeline");
    expect(router.currentRoute.value.path).toBe(RESTORE_STATUS_PATH);

    vi.mocked(GetDbRestoreStatus).mockRejectedValue(new Error("连接中断"));
    await router.push("/sys/backup");
    expect(router.currentRoute.value.path).toBe(RESTORE_STATUS_PATH);

    vi.mocked(GetDbRestoreStatus).mockResolvedValue({ running: false });
    await router.push("/sys/backup");
    expect(router.currentRoute.value.path).toBe("/sys/backup");
  });

  it("提交恢复请求期间停留在备份页面", async () => {
    const router = createTestRouter();
    vi.mocked(GetDbRestoreStatus).mockResolvedValue({ running: false });
    await router.push("/sys/backup");

    restoreSubmitting.value = true;
    await router.push("/cert/pipeline");
    expect(router.currentRoute.value.path).toBe("/sys/backup");
  });

  it("首次访问无法确认恢复状态时等待服务端确认", async () => {
    const router = createTestRouter();
    vi.mocked(GetDbRestoreStatus).mockRejectedValue(new Error("连接中断"));

    await router.push("/cert/pipeline");
    expect(router.currentRoute.value.path).toBe(RESTORE_STATUS_PATH);
  });
});
