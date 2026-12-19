import assert from "node:assert/strict";
import AcmeClient from "./client.js";
import { createPrivateEcdsaKey } from "./crypto/index.js";

declare const describe: any;
declare const it: any;

const ORDER_URL = "https://ca.example/order/1";
let sharedKey: Promise<Buffer> | null = null;
const getKey = () => (sharedKey ??= createPrivateEcdsaKey("P-256"));

async function withClock<T>(fn: (clock: { elapsed: number }) => Promise<T>) {
    const clock = { elapsed: 0 };
    const orig = globalThis.setTimeout;
    (globalThis as any).setTimeout = (cb: (...args: any[]) => void, delay?: number) => {
        clock.elapsed += Number(delay);
        return orig(cb, 0);
    };
    try {
        return { result: await fn(clock), clock };
    } finally {
        (globalThis as any).setTimeout = orig;
    }
}

async function createClient(backoffAttempts = 3, apiRequest?: (url: string) => Promise<any>) {
    const client: any = new AcmeClient({ directoryUrl: "https://ca.example/directory", accountKey: await getKey(), accountUrl: "https://ca.example/acct/1", backoffAttempts, backoffMin: 5000, backoffMax: 30000, logger: { info: () => {} } });
    if (apiRequest) client.api.apiRequest = apiRequest;
    return client;
}

describe("Client 订单轮询与错误透传", () => {
    it("退避 9 次可等待超过 110 秒成功，一直 processing 累计等 185 秒（6 次为 95 秒）", async () => {
        let elapsed = 0;
        const queries: number[] = [];
        const client9 = await createClient(9, async (url) => {
            assert.equal(url, ORDER_URL);
            queries.push(elapsed);
            return elapsed >= 110_000 ? { data: { status: "valid", certificate: "https://ca.example/cert/1" } } : { data: { status: "processing" } };
        });
        const ok = await withClock(async (c) => {
            const origReq = client9.api.apiRequest;
            client9.api.apiRequest = (u: string) => { elapsed = c.elapsed; return origReq(u); };
            return client9.waitForValidStatus({ url: ORDER_URL });
        });
        assert.equal(ok.result.status, "valid");
        assert.deepEqual(queries, [0, 5_000, 15_000, 35_000, 65_000, 95_000, 125_000]);

        for (const [attempts, expectedElapsed] of [[9, 185_000], [6, 95_000]] as const) {
            let count = 0;
            const c = await createClient(attempts, async () => { count++; return { data: { status: "processing" } }; });
            const { clock } = await withClock(() => assert.rejects(c.waitForValidStatus({ url: ORDER_URL }), /pending or processing/));
            assert.equal(count, attempts);
            assert.equal(clock.elapsed, expectedElapsed);
        }
    });

    it("finalize 被拒抛带状态码与类型的 AcmeApiError；订单 invalid 保留 type 且无 detail 时退回 type", async () => {
        const client = await createClient();
        client.http.signedRequest = async () => ({ status: 400, data: { type: "urn:ietf:params:acme:error:badCSR", detail: "Disallowed Key Usage: keyEncipherment" } });
        await assert.rejects(
            client.finalizeOrder({ url: ORDER_URL, finalize: `${ORDER_URL}/finalize` }, "-----BEGIN CERTIFICATE REQUEST-----\nAA==\n-----END CERTIFICATE REQUEST-----"),
            { name: "AcmeApiError", message: "Disallowed Key Usage: keyEncipherment", status: 400, type: "urn:ietf:params:acme:error:badCSR" }
        );
        for (const [error, message] of [
            [{ type: "urn:ietf:params:acme:error:badCSR", detail: "Key usage rejected" }, "校验失败：Key usage rejected"],
            [{ type: "urn:ietf:params:acme:error:badCSR" }, "校验失败：urn:ietf:params:acme:error:badCSR"],
        ] as const) {
            const c = await createClient(3, async () => ({ data: { status: "invalid", error } }));
            await assert.rejects(c.waitForValidStatus({ url: ORDER_URL }), { message, type: "urn:ietf:params:acme:error:badCSR" });
        }
    });
});
