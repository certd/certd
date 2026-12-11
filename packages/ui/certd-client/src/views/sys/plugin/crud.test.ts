import { describe, expect, it, vi } from "vitest";
import { ref } from "vue";

const { getList } = vi.hoisted(() => ({ getList: vi.fn().mockResolvedValue({ records: [], total: 0 }) }));

vi.mock("./api", () => ({ GetList: getList }));
vi.mock("/src/locales", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("ant-design-vue", () => ({ Modal: {}, notification: {} }));
vi.mock("js-yaml", () => ({ default: {} }));
vi.mock("./use-import", () => ({ usePluginImport: () => ({}) }));
vi.mock("./use-config", () => ({ usePluginConfig: () => ({}) }));
vi.mock("./use-ai-dev", () => ({ usePluginAiDev: () => ({}) }));
vi.mock("./use-online-install", () => ({ useOnlineInstall: () => ({}) }));
vi.mock("/src/store/settings/index", () => ({ useSettingStore: () => ({}) }));
vi.mock("/@/store/plugin", () => ({ usePluginStore: () => ({}) }));
vi.mock("/@/components/plugins/common/kv-input.vue", () => ({ default: {} }));
vi.mock("./components/depend-plugins-input.vue", () => ({ default: {} }));
vi.mock("./components/plugin-author-field.vue", () => ({ default: {} }));
vi.mock("@fast-crud/fast-crud", () => ({ compute: (fn: any) => fn, dict: (opts: any) => opts }));

import createCrudOptions from "./crud";

function createPageRequest(activeSource: string) {
  const context: any = { lastSyncTime: ref(0), syncLoading: ref(false), syncOnlinePlugins: vi.fn(), activeSource: ref(activeSource) };
  const { crudOptions } = createCrudOptions({ crudExpose: {} as any, context });
  return crudOptions.request!.pageRequest!;
}

describe("plugin crud pageRequest", () => {
  it("重置查询条件后仍按当前来源标签查询", async () => {
    getList.mockClear();
    const pageRequest = createPageRequest("builtIn");

    await pageRequest({ page: { offset: 0, limit: 20 }, query: {} } as any);

    expect(getList.mock.calls[0][0].query.type).toBe("builtIn");
  });

  it("查询条件已带来源时保持原值", async () => {
    getList.mockClear();
    const pageRequest = createPageRequest("store");

    await pageRequest({ page: { offset: 0, limit: 20 }, query: { type: "store" } } as any);

    expect(getList.mock.calls[0][0].query.type).toBe("store");
  });
});
