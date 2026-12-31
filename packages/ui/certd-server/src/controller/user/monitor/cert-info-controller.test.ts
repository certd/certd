import assert from "node:assert/strict";
import { CertInfoController } from "./cert-info-controller.js";

describe("CertInfoController.page 流水线归属", () => {
  for (const scope of [
    { userId: 2, projectId: undefined },
    { userId: -1, projectId: 20 },
  ]) {
    it(`隐藏越权关联的标题并保留合法关联 (${JSON.stringify(scope)})`, async () => {
      const controller = new CertInfoController();
      const records = [
        { pipelineId: 1, pipeline: undefined },
        { pipelineId: 2, pipeline: undefined },
      ];
      const ownPipeline = { id: 2, title: "自己的流水线" };
      Object.assign(controller, {
        getProjectUserIdRead: async () => scope,
        sysSettingService: { getPublicSettings: async () => ({}) },
        service: { page: async () => ({ records }) },
        pipelineService: {
          async getSimplePipelines(ids: number[], userId?: number, projectId?: number) {
            assert.deepEqual(ids, [1, 2]);
            assert.equal(userId, scope.userId);
            assert.equal(projectId, scope.projectId);
            return [ownPipeline];
          },
        },
        ok: (data: unknown) => data,
      });
      await controller.page({});
      assert.equal(records[0].pipeline, undefined);
      assert.deepEqual(records[1].pipeline, ownPipeline);
    });
  }
});
