import assert from "node:assert/strict";
import { UserService } from "./user-service.js";

describe("UserService.forgotPassword", () => {
  it("finds mobile accounts by phone code and number", async () => {
    const service = new UserService();
    let findQuery: Record<string, unknown> | undefined;
    let resetUserId: number | undefined;
    service.findOne = async query => {
      findQuery = query;
      return { id: 17 } as any;
    };
    service.resetPassword = async userId => {
      resetUserId = userId;
    };

    await service.forgotPassword({
      type: "mobile",
      input: "5551234",
      phoneCode: "1",
      validateCode: "unused-by-service",
      password: "new-password",
      confirmPassword: "new-password",
    });

    assert.deepEqual(findQuery, { mobile: "5551234", phoneCode: "1" });
    assert.equal(resetUserId, 17);
  });
});
