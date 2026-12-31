import { describe, expect, it, vi } from "vitest";

const { requestService, projectStore, userStore, responseInterceptor } = vi.hoisted(() => {
  const responseInterceptor: { rejected?: (error: { config: unknown; response: { status: number; config: unknown }; message: string }) => Promise<never> } = {};
  const requestService = Object.assign(
    vi.fn((config: unknown) => Promise.resolve(config)),
    {
      interceptors: {
        request: { use: vi.fn() },
        response: {
          use: vi.fn((_success, rejected) => {
            responseInterceptor.rejected = rejected;
          }),
        },
      },
    }
  );
  return {
    requestService,
    projectStore: { isEnterprise: true, currentProject: { id: 42 } },
    userStore: { getToken: undefined, logout: vi.fn() },
    responseInterceptor,
  };
});

vi.mock("axios", () => ({ default: { create: () => requestService } }));
vi.mock("../store/project", () => ({ useProjectStore: () => projectStore }));
vi.mock("/@/store/user", () => ({ useUserStore: () => userStore }));
vi.mock("/@/locales", () => ({ i18n: { global: { locale: { value: "zh-CN" } } } }));
vi.mock("/src/utils/util.env", () => ({ env: { API: "/api" } }));
vi.mock("./tools", () => ({ errorLog: vi.fn(), errorCreate: vi.fn() }));

import { loadAllSettings } from "../store/settings/api.basic";
import { loginByPasskey } from "../store/user/api.user";

describe("request default params", () => {
  it("adds the current project when params is undefined", async () => {
    const result = await loadAllSettings();

    expect(result).toMatchObject({
      url: "/basic/settings/all",
      params: { projectId: 42 },
    });
  });
});

describe("Passkey login unauthorized responses", () => {
  it("does not log out the current session when Passkey login returns 401", async () => {
    userStore.logout.mockClear();
    const config = await loginByPasskey({ credential: {}, challenge: "challenge" });
    const error = { config, response: { status: 401, config }, message: "Unauthorized" };

    await expect(responseInterceptor.rejected?.(error)).rejects.toBe(error);
    expect(userStore.logout).not.toHaveBeenCalled();
  });

  it("still logs out when another request returns 401", async () => {
    userStore.logout.mockClear();
    const config = { url: "/mine/info" };
    const error = { config, response: { status: 401, config }, message: "Unauthorized" };

    await expect(responseInterceptor.rejected?.(error)).rejects.toBe(error);
    expect(userStore.logout).toHaveBeenCalledWith(true, true);
  });
});
