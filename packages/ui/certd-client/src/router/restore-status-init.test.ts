import { expect, it, vi } from "vitest";

const { loadBackupApi, getRestoreStatus } = vi.hoisted(() => ({
  loadBackupApi: vi.fn(),
  getRestoreStatus: vi.fn().mockResolvedValue({ running: false }),
}));

vi.mock("/src/layout/layout-outside.vue", () => ({ default: {} }));
vi.mock("/src/views/framework/error/404.vue", () => ({ default: {} }));
vi.mock("/@/views/sys/backup/api", () => {
  loadBackupApi();
  return { GetDbRestoreStatus: getRestoreStatus };
});

it("注册恢复路由时不加载依赖路由的备份 API，查询状态时才加载", async () => {
  const { outsideResource } = await import("./source/outside");
  expect(outsideResource.some(route => route.path === "/restore-status")).toBe(true);
  expect(loadBackupApi).not.toHaveBeenCalled();

  const { refreshDatabaseRestoreStatus } = await import("./restore-status");
  await expect(refreshDatabaseRestoreStatus()).resolves.toBe(false);
  expect(getRestoreStatus).toHaveBeenCalledOnce();
});
