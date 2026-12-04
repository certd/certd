import assert from "node:assert/strict";
import { resolvePublicPinnedLookup } from "./verify.js";

declare const describe: any;
declare const it: any;

describe("challenge private network policy", () => {
  it("默认拒绝解析到私网/回环的本地名称", async () => {
    await assert.rejects(() => resolvePublicPinnedLookup("localhost"), /非公网地址/);
  });

  it("受控内网ACME可显式允许私网/回环目标", async () => {
    const lookup = await resolvePublicPinnedLookup("localhost", undefined, true);
    assert.equal(typeof lookup, "function");
  });
});
