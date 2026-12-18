import assert from "node:assert/strict";
import { AcmeController } from "./acme-controller.js";

describe("AcmeController 国密/证书路由", () => {
  it("finalize 与 cert 路由分别调用 Service 对应方法", async () => {
    const calls: any[] = [];
    const controller: any = new AcmeController();
    const ctx: any = { path: "/api/acme/1/finalize/order-1", set() {}, status: 0, body: null, type: "" };
    controller.ctx = ctx;
    controller.acmeService = {
      prepareResponse() {},
      respondError(_ctx: any, e: any) {
        throw e;
      },
      async finalizeOrder(_ctx: any, caId: number, id: string, body: any) {
        calls.push(["finalize", caId, id, body]);
        return { status: "valid" };
      },
      async getCertificate(_ctx: any, caId: number, id: string, body: any) {
        calls.push(["cert", caId, id, body]);
        return "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n";
      },
    };
    const body = { protected: "p", payload: "e30", signature: "s" };
    const finalized = await controller.finalize(1, "order-1", body);
    assert.equal(finalized.status, "valid");
    const cert = await controller.cert(1, "order-1", body);
    assert.match(cert, /BEGIN CERTIFICATE/);
    assert.deepEqual(calls, [
      ["finalize", 1, "order-1", body],
      ["cert", 1, "order-1", body],
    ]);
    assert.equal(ctx.type, "application/pem-certificate-chain");
  });
});
