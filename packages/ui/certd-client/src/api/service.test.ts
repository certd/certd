import { describe, expect, it, vi } from "vitest";

const { requestService, projectStore, userStore } = vi.hoisted(() => {
  const requestService = Object.assign(
    vi.fn((config: unknown) => Promise.resolve(config)),
    {
      interceptors: {
        request: { use: vi.fn() },
        response: { use: vi.fn() },
      },
    }
  );
  return {
    requestService,
    projectStore: { isEnterprise: true, currentProject: { id: 42 } },
    userStore: { getToken: undefined },
  };
});

vi.mock("axios", () => ({ default: { create: () => requestService } }));
vi.mock("../store/project", () => ({ useProjectStore: () => projectStore }));
vi.mock("/@/store/user", () => ({ useUserStore: () => userStore }));
vi.mock("/@/locales", () => ({ i18n: { global: { locale: { value: "zh-CN" } } } }));
vi.mock("/src/utils/util.env", () => ({ env: { API: "/api" } }));
vi.mock("./tools", () => ({ errorLog: vi.fn(), errorCreate: vi.fn() }));

import { loadAllSettings } from "../store/settings/api.basic";

describe("request default params", () => {
  it("adds the current project when params is undefined", async () => {
    const result = await loadAllSettings();

    expect(result).toMatchObject({
      url: "/basic/settings/all",
      params: { projectId: 42 },
    });
  });
});
