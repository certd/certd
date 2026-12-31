import { describe, expect, it, vi } from "vitest";

vi.mock("@fast-crud/fast-crud", () => ({
  compute: (value: unknown) => value,
  dict: (value: unknown) => value,
}));
vi.mock("ant-design-vue", () => ({ Tag: "a-tag", Tooltip: "a-tooltip" }));
vi.mock("/src/locales", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

import createCrudOptions from "./crud";

describe("backup status column", () => {
  it("shows backup failure details in a tooltip", () => {
    const { crudOptions } = createCrudOptions({
      crudExpose: {} as any,
      context: { getFiles: () => [] } as any,
    });
    const statusColumn = (crudOptions.columns as any).status.column;
    const error = "MySQL database backup failed because a table uses a non-InnoDB engine";

    const result = statusColumn.cellRender({ row: { status: "failed", error } });

    expect(result.type).toBe("a-tooltip");
    expect(result.props.title).toBe(error);
    expect(result.children[0].type).toBe("a-tag");
  });
});
