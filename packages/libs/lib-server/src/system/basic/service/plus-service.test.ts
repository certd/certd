import assert from "node:assert/strict";
import { PlusService } from "./plus-service.js";

function createPlusRequestService() {
  return {
    plusServerBaseUrls: ["https://primary", "https://backup"],
    _validPlusServerBaseUrl: null,
    _lastCheckTime: 0,
  };
}

describe("PlusService.requestWithToken", () => {
  it("falls back to the next Plus server when the current server returns 504", async () => {
    const service = new PlusService();
    const plusRequestService = createPlusRequestService();
    service.getPlusRequestService = async () => plusRequestService as any;

    const usedBaseUrls: string[] = [];
    const result = await (service as any).requestWithPlusServerFallback(async (requestService: any) => {
      usedBaseUrls.push(requestService._validPlusServerBaseUrl);
      if (requestService._validPlusServerBaseUrl === "https://primary") {
        const error: any = new Error("Request failed with status code 504");
        error.code = "ERR_BAD_RESPONSE";
        error.response = { status: 504 };
        throw error;
      }
      return { recordId: "ok" };
    });

    assert.deepEqual(result, { recordId: "ok" });
    assert.deepEqual(usedBaseUrls, ["https://primary", "https://backup"]);
    assert.equal(plusRequestService._validPlusServerBaseUrl, "https://backup");
  });

  it("does not switch Plus server for non-retryable errors", async () => {
    const service = new PlusService();
    const plusRequestService = createPlusRequestService();
    service.getPlusRequestService = async () => plusRequestService as any;

    const usedBaseUrls: string[] = [];
    await assert.rejects(
      () =>
        (service as any).requestWithPlusServerFallback(async (requestService: any) => {
          usedBaseUrls.push(requestService._validPlusServerBaseUrl);
          const error: any = new Error("Unauthorized");
          error.response = { status: 401 };
          throw error;
        }),
      /Unauthorized/
    );

    assert.deepEqual(usedBaseUrls, ["https://primary"]);
  });
});
