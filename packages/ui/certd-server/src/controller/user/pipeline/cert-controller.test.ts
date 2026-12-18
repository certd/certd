import assert from "node:assert/strict";
import { CertController } from "./cert-controller.js";

describe("CertController project ownership", () => {
  for (const route of ["getCert", "downloadZip"] as const) {
    it(`rejects ${route} when the pipeline belongs to another project`, async () => {
      const controller = new CertController();
      let certificateRead = false;
      controller.getProjectUserIdRead = async () => ({ projectId: 5, userId: -1 });
      controller.pipelineService = {
        async info() {
          return { projectId: 9, userId: -1 };
        },
        async getPipelineUserId() {
          return -1;
        },
      } as any;
      controller.storeService = {
        async getPipelinePrivateVars() {
          certificateRead = true;
          return { cert: { crt: "certificate" } };
        },
      } as any;
      controller.isAdmin = async () => true;

      await assert.rejects(() => controller[route](42));
      assert.equal(certificateRead, false);
    });
  }
});
