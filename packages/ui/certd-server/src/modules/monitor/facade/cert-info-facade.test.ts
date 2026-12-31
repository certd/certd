import assert from "node:assert/strict";
import { Constants } from "@certd/lib-server";
import { CertInfoFacade } from "./cert-info-facade.js";

describe("CertInfoFacade.getCertInfo 自动申请归属上下文", () => {
  for (const createNew of [false, true]) {
    it(`向触发入口传递用户和项目 (${createNew ? "新建流水线" : "已有证书关联"})`, async () => {
      const facade = new CertInfoFacade();
      const applying = new Error("applying");
      let checked = false;
      Object.assign(facade, {
        certInfoService: {
          async getMatchCertList() {
            if (createNew) {
              return [];
            }
            return [{ pipelineId: 1, expiresTime: 0 }];
          },
        },
        createAutoPipeline: async () => ({ id: 1 }),
        async triggerApplyPipeline(req: { pipelineId: number; userId: number; projectId: number }) {
          assert.deepEqual(req, { pipelineId: 1, userId: -1, projectId: 20 });
          checked = true;
          throw applying;
        },
      });
      await assert.rejects(() => facade.getCertInfo({ domains: "example.com", userId: -1, projectId: 20, autoApply: true }), applying);
      assert.equal(checked, true);
    });
  }
});

describe("CertInfoFacade.triggerApplyPipeline", () => {
  it("rejects a certificate without a linked pipeline", async () => {
    const facade = new CertInfoFacade();
    await assert.rejects(
      () => facade.triggerApplyPipeline({ pipelineId: null, userId: 2 }),
      (error: { code: number }) => {
        assert.equal(error.code, Constants.res.openCertNotFound.code);
        return true;
      }
    );
  });

  it("returns the applying response for an accessible running project pipeline", async () => {
    const facade = new CertInfoFacade();
    Object.assign(facade, {
      pipelineService: {
        async getSimplePipelines(ids: number[], userId: number, projectId?: number) {
          assert.deepEqual(ids, [1]);
          assert.equal(userId, -1);
          assert.equal(projectId, 20);
          return [{ id: 1 }];
        },
        async getStatus() {
          return { status: "running" };
        },
        async trigger() {
          assert.fail("运行中的流水线不应再次触发");
        },
      },
      certInfoService: {
        async getByPipelineId() {
          return { id: 2 };
        },
      },
    });
    await assert.rejects(
      () => facade.triggerApplyPipeline({ pipelineId: 1, userId: -1, projectId: 20 }),
      (error: { code: number }) => {
        assert.equal(error.code, Constants.res.openCertApplying.code);
        return true;
      }
    );
  });

  for (const scope of [
    { userId: 2, projectId: undefined },
    { userId: -1, projectId: 20 },
  ]) {
    it(`rejects an inaccessible linked pipeline before reading status or triggering it (${JSON.stringify(scope)})`, async () => {
      const facade = new CertInfoFacade();
      let statusRead = false;
      let triggered = false;
      Object.assign(facade, {
        pipelineService: {
          async getSimplePipelines(ids: number[], userId: number, projectId?: number) {
            assert.deepEqual(ids, [1]);
            assert.equal(userId, scope.userId);
            assert.equal(projectId, scope.projectId);
            return [];
          },
          async getStatus() {
            statusRead = true;
            return { status: "running" };
          },
          async trigger() {
            triggered = true;
          },
        },
        certInfoService: {
          async getByPipelineId() {
            return { id: 2 };
          },
        },
      });
      await assert.rejects(
        () => facade.triggerApplyPipeline({ pipelineId: 1, ...scope }),
        (error: { code: number }) => {
          assert.equal(error.code, Constants.res.openCertNotFound.code);
          return true;
        }
      );
      assert.equal(statusRead, false);
      assert.equal(triggered, false);
    });
  }

  it("returns a pipeline error when the pipeline failed within the last three hours", async () => {
    const facade = new CertInfoFacade();
    let triggered = false;
    facade.pipelineService = {
      async getSimplePipelines() {
        return [{ id: 1, title: "自己的流水线" }];
      },
      async getStatus() {
        return {
          status: "error",
          updateTime: new Date(Date.now() - 2 * 60 * 60 * 1000),
        };
      },
      async trigger() {
        triggered = true;
      },
    } as any;
    facade.certInfoService = {} as any;

    await assert.rejects(
      () => facade.triggerApplyPipeline({ pipelineId: 1, userId: 2 }),
      (error: any) => {
        assert.equal(error.code, 20015);
        return true;
      }
    );
    assert.equal(triggered, false);
  });

  it("retries a pipeline that failed more than three hours ago", async function (this: Mocha.Context) {
    this.timeout(5000);
    const facade = new CertInfoFacade();
    let triggered = false;
    facade.pipelineService = {
      async getSimplePipelines() {
        return [{ id: 1, title: "自己的流水线" }];
      },
      async getStatus() {
        return {
          status: "error",
          updateTime: new Date(Date.now() - 3 * 60 * 60 * 1000 - 1),
        };
      },
      async trigger(id: number) {
        assert.equal(id, 1);
        triggered = true;
      },
    } as any;
    facade.certInfoService = {
      async getByPipelineId() {
        return { id: 2 };
      },
    } as any;

    await assert.rejects(
      () => facade.triggerApplyPipeline({ pipelineId: 1, userId: 2 }),
      (error: any) => {
        assert.equal(error.code, 20013);
        return true;
      }
    );
    assert.equal(triggered, true);
  });
});
