import assert from "node:assert/strict";
import { CodeService } from "./code-service.js";

describe("CodeService validation values", () => {
  it("consumes a validation value only when its state matches", () => {
    const service = new CodeService();
    const code = service.setValidationValue({ state: "expected", userId: 7 });

    assert.equal(
      service.consumeValidationValue(code, value => value.state === "other"),
      undefined
    );
    assert.deepEqual(service.getValidationValue(code), { state: "expected", userId: 7 });
    assert.deepEqual(
      service.consumeValidationValue(code, value => value.state === "expected"),
      { state: "expected", userId: 7 }
    );
    assert.equal(service.getValidationValue(code), undefined);
    assert.equal(service.consumeValidationValue(code), undefined);
  });
});
