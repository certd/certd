import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  isEnterprise: true,
  request: vi.fn(),
  openFormDialog: vi.fn(),
  ListGrants: vi.fn(),
  AddGrant: vi.fn(),
  warning: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

vi.mock("@fast-crud/fast-crud", () => ({
  compute: (fn: any) => fn,
  dict: (opts: any) => opts,
}));
vi.mock("ant-design-vue", () => ({
  notification: {
    warning: state.warning,
    success: state.success,
    error: state.error,
    info: state.info,
  },
}));
vi.mock("/@/use/use-dialog", () => ({
  useFormDialog: () => ({ openFormDialog: state.openFormDialog }),
}));
vi.mock("/@/api/service", () => ({ request: state.request }));
vi.mock("/src/locales", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("/@/store/project", () => ({ useProjectStore: () => ({ isEnterprise: state.isEnterprise }) }));
vi.mock("./api", () => ({ localCaApi: { ListGrants: state.ListGrants, AddGrant: state.AddGrant } }));

import { useLocalCaGrantDialogs } from "./use-grant";

function mockOptionsSuccess() {
  state.request.mockImplementation(async (config: any) => {
    if (config.url.includes("/sys/authority/user/getSimpleUsers")) {
      return [{ id: 2, username: "user2" }];
    }
    if (config.url.includes("/sys/enterprise/project/page")) {
      return {
        records: [
          { id: 10, name: "Project A", disabled: false },
          { id: 11, name: "Disabled Project", disabled: true },
        ],
      };
    }
    throw new Error(`unexpected url: ${config.url}`);
  });
}

async function openGrantDialog(dialogs = useLocalCaGrantDialogs()) {
  await dialogs.openAddGrant({
    caId: 1,
    caType: "intermediate",
    runStepUp: async (_title, _desc, action) => {
      await action();
      return true;
    },
  });
  const call = state.openFormDialog.mock.calls[state.openFormDialog.mock.calls.length - 1];
  return call?.[0];
}

describe("local CA grant dialog", () => {
  beforeEach(() => {
    state.isEnterprise = true;
    state.request.mockReset();
    state.openFormDialog.mockReset();
    state.openFormDialog.mockResolvedValue(undefined);
    state.ListGrants.mockReset();
    state.ListGrants.mockResolvedValue([]);
    state.AddGrant.mockReset();
    state.AddGrant.mockResolvedValue({});
    state.warning.mockReset();
    state.success.mockReset();
    state.error.mockReset();
    state.info.mockReset();
  });

  it("企业模式下显示用户和项目授权，并过滤已禁用项目", async () => {
    mockOptionsSuccess();
    const options = await openGrantDialog();
    expect(options).toBeTruthy();
    expect(options.columns.mode.dict.data.map((item: any) => item.value)).toEqual(["user", "project"]);
    expect(options.columns.projectId).toBeTruthy();
    expect(options.columns.projectId.dict.data.map((item: any) => ({ label: item.label, value: item.value }))).toEqual([{ label: "Project A", value: 10 }]);
  });

  it("非企业模式下只显示用户授权且不请求项目列表", async () => {
    state.isEnterprise = false;
    mockOptionsSuccess();
    const options = await openGrantDialog();
    expect(options.columns.mode.dict.data.map((item: any) => item.value)).toEqual(["user"]);
    expect(options.columns.projectId).toBeUndefined();
    expect(state.request.mock.calls.some(([config]) => String(config.url).includes("project/page"))).toBe(false);
  });

  it("企业模式提交项目授权时传递 grantProjectId", async () => {
    mockOptionsSuccess();
    const options = await openGrantDialog();
    await options.onSubmit({ mode: "project", projectId: 10 });
    expect(state.AddGrant).toHaveBeenCalledWith({ id: 1, grantProjectId: 10 });
  });

  it("非企业模式提交用户授权时传递 grantUserId", async () => {
    state.isEnterprise = false;
    mockOptionsSuccess();
    const options = await openGrantDialog();
    await options.onSubmit({ mode: "user", userId: 2 });
    expect(state.AddGrant).toHaveBeenCalledWith({ id: 1, grantUserId: 2 });
  });

  it("目标加载失败不缓存失败状态，再次打开会重试", async () => {
    const dialogs = useLocalCaGrantDialogs();
    state.request.mockRejectedValue(new Error("network down"));
    const first = await openGrantDialog(dialogs);
    expect(first).toBeUndefined();
    expect(state.warning).toHaveBeenCalled();

    mockOptionsSuccess();
    const second = await openGrantDialog(dialogs);
    expect(second).toBeTruthy();
    const userCalls = state.request.mock.calls.filter(([config]) => String(config.url).includes("getSimpleUsers")).length;
    const projectCalls = state.request.mock.calls.filter(([config]) => String(config.url).includes("project/page")).length;
    expect(userCalls).toBeGreaterThanOrEqual(2);
    expect(projectCalls).toBeGreaterThanOrEqual(2);
  });

  it("用户与项目加载状态独立，一个失败不影响另一个且只重试失败项", async () => {
    let failUsers = true;
    state.request.mockImplementation(async (config: any) => {
      if (config.url.includes("/sys/authority/user/getSimpleUsers")) {
        if (failUsers) {
          throw new Error("users failed");
        }
        return [{ id: 2, username: "user2" }];
      }
      if (config.url.includes("/sys/enterprise/project/page")) {
        return { records: [{ id: 10, name: "Project A", disabled: false }] };
      }
      throw new Error(`unexpected url: ${config.url}`);
    });

    const dialogs = useLocalCaGrantDialogs();
    const first = await openGrantDialog(dialogs);
    expect(first).toBeTruthy();
    expect(first.columns.projectId.dict.data.map((item: any) => ({ label: item.label, value: item.value }))).toEqual([{ label: "Project A", value: 10 }]);

    failUsers = false;
    const second = await openGrantDialog(dialogs);
    expect(second.columns.userId.dict.data.map((item: any) => ({ label: item.label, value: item.value }))).toEqual([{ label: "user2", value: 2 }]);
    const projectCalls = state.request.mock.calls.filter(([config]) => String(config.url).includes("project/page")).length;
    const userCalls = state.request.mock.calls.filter(([config]) => String(config.url).includes("getSimpleUsers")).length;
    expect(projectCalls).toBe(1);
    expect(userCalls).toBe(2);
  });
});
