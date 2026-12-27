import assert from "node:assert/strict";
import { SysUserAccessController } from "./access-controller.js";

describe("SysUserAccessController", () => {
  it("lists user access summaries without returning access settings", async () => {
    const controller = new SysUserAccessController();
    let pageRequest: any;
    controller.service = {
      async page(req: any) {
        pageRequest = req;
        return {
          records: [
            {
              id: 4,
              userId: 8,
              name: "dns access",
              type: "dns",
              subtype: "example",
              projectId: 3,
              createTime: new Date("2026-01-01T00:00:00.000Z"),
              setting: "masked credentials",
              encryptSetting: "encrypted credentials",
            },
          ],
          total: 1,
          offset: 0,
          limit: 10,
        };
      },
    } as any;
    const result = await controller.page({ query: { userId: 8, name: "dns access", setting: "secret", type: "dns" }, page: { offset: 0, limit: 10 } });

    assert.equal(pageRequest.query.userId, 8);
    assert.equal(pageRequest.query.type, "dns");
    assert.equal(pageRequest.query.setting, undefined);
    assert.deepEqual(result.data.records[0], {
      id: 4,
      userId: 8,
      name: "dns access",
      type: "dns",
      subtype: "example",
      projectId: 3,
      createTime: new Date("2026-01-01T00:00:00.000Z"),
    });
  });

  it("filters the list to user-owned entries and validates delete ownership", async () => {
    const controller = new SysUserAccessController();
    let pageRequest: any;
    const deleted: Array<{ ids: number[]; where: any }> = [];
    controller.service = {
      async page(req: any) {
        pageRequest = req;
        return { records: [], total: 0, offset: 0, limit: 10 };
      },
      async info(id: number) {
        return { id, userId: id };
      },
      async delete(ids: number[], where: any) {
        deleted.push({ ids, where });
      },
    } as any;
    (controller as any).auditLog = async () => {};

    await controller.page({ query: {} });
    assert.equal(pageRequest.query.userId.type, "moreThan");
    assert.equal(pageRequest.query.userId.value, 0);

    await assert.rejects(() => controller.page({ query: { userId: -1 } }), /用户ID/);
    await assert.rejects(() => controller.delete(0), /用户授权不存在/);
    await assert.rejects(() => controller.delete(-1), /用户授权不存在/);
    await controller.delete(8);

    assert.deepEqual(deleted, [{ ids: [8], where: { userId: 8 } }]);
  });
});
