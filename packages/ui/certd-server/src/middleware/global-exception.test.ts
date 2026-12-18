import assert from "node:assert/strict";
import { SecurityCacheCapacityError } from "@certd/basic";
import { GlobalExceptionMiddleware } from "./global-exception.js";

describe("GlobalExceptionMiddleware security cache capacity", () => {
  it("转换成明确的503业务错误响应", async () => {
    const middleware = new GlobalExceptionMiddleware().resolve();
    const ctx: any = {
      url: "/passkey/login",
      status: 200,
    };

    await middleware(ctx, async () => {
      throw new SecurityCacheCapacityError();
    });

    assert.equal(ctx.status, 200);
    assert.equal(ctx.body.code, 503);
    assert.match(ctx.body.message, /认证安全状态容量已满/);
  });
});
