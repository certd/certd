import assert from "node:assert/strict";
import { SiteInfoController } from "./site-ip-controller.js";

describe("SiteInfoController site ownership", () => {
  it("checks site ownership before checking all site IPs", async () => {
    const controller = new SiteInfoController();
    let siteInfoRead = false;
    controller.checkOwner = async () => {
      throw new Error("site read denied");
    };
    controller.siteInfoService = {
      async info() {
        siteInfoRead = true;
      },
    } as any;

    await assert.rejects(() => controller.checkAll(81), /site read denied/);
    assert.equal(siteInfoRead, false);
  });

  it("checks site write ownership before syncing site IPs", async () => {
    const controller = new SiteInfoController();
    let siteInfoRead = false;
    controller.checkOwner = async () => {
      throw new Error("site write denied");
    };
    controller.siteInfoService = {
      async info() {
        siteInfoRead = true;
      },
    } as any;

    await assert.rejects(() => controller.sync(81), /site write denied/);
    assert.equal(siteInfoRead, false);
  });

  it("checks site write ownership before adding an IP record", async () => {
    const controller = new SiteInfoController();
    let siteAddCalled = false;
    controller.getProjectUserIdWrite = async () => ({ projectId: 5, userId: -1 });
    controller.checkOwner = async () => {
      throw new Error("site write denied");
    };
    controller.service = {
      async add() {
        siteAddCalled = true;
      },
    } as any;

    await assert.rejects(() => controller.add({ siteId: 81 }), /site write denied/);
    assert.equal(siteAddCalled, false);
  });

  it("checks target site ownership before moving an IP record", async () => {
    const controller = new SiteInfoController();
    const ownerChecks: unknown[][] = [];
    let updateCalled = false;
    controller.checkOwner = async (service, id, permission) => {
      ownerChecks.push([service, id, permission]);
      if (id === 81) {
        return {} as any;
      }
      throw new Error("target site write denied");
    };
    const siteService = {};
    controller.siteInfoService = siteService as any;
    controller.service = {
      async update() {
        updateCalled = true;
      },
    } as any;

    await assert.rejects(() => controller.update({ id: 22, siteId: 99 }), /target site write denied/);
    assert.deepEqual(
      ownerChecks.map(([, id, permission]) => [id, permission]),
      [
        [22, "write"],
        [99, "write"],
      ]
    );
    assert.equal(ownerChecks[1][0], siteService);
    assert.equal(updateCalled, false);
  });
});
