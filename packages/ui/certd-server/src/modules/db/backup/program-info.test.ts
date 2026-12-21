import assert from "node:assert/strict";
import { getCertdVersion } from "./program-info.js";

describe("database backup program info", () => {
  it("读取Certd版本号", () => {
    assert.match(getCertdVersion(), /^\d+\.\d+\.\d+/);
  });
});
