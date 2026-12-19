import assert from "node:assert/strict";
import AcmeClient from "./client.js";
import { createPrivateRsaKey } from "./crypto/index.js";

declare const describe: any;
declare const it: any;

const ORDER_URL = "https://ca.example/order/1";

/**
 * 用模拟时钟执行：打桩 setTimeout 记录每次等待并累加为已过去的时间，回调立即执行
 */
async function withSimulatedClock<T>(fn: (clock: { elapsed: number; delays: number[] }) => Promise<T>) {
    const clock = { elapsed: 0, delays: [] as number[] };
    const originalSetTimeout = globalThis.setTimeout;
    (globalThis as any).setTimeout = (callback: (...args: any[]) => void, delay?: number) => {
        clock.delays.push(Number(delay));
        clock.elapsed += Number(delay);
        return originalSetTimeout(callback, 0);
    };
    try {
        return { result: await fn(clock), clock };
    } finally {
        (globalThis as any).setTimeout = originalSetTimeout;
    }
}

/**
 * 真实的 Client 与重试逻辑，只替换发往颁发机构的查询：
 * validAt 为订单变为 valid 的时刻（毫秒），不传表示一直 processing
 */
async function createClient(backoffAttempts: number, clockRef: { current?: { elapsed: number } }, validAt?: number) {
    const client: any = new AcmeClient({
        directoryUrl: "https://ca.example/directory",
        accountKey: await createPrivateRsaKey(),
        backoffAttempts,
        backoffMin: 5000,
        backoffMax: 30000,
        logger: { info: () => {} },
    });
    const queries: number[] = [];
    client.api.apiRequest = async (url: string) => {
        assert.equal(url, ORDER_URL);
        const elapsed = clockRef.current?.elapsed || 0;
        queries.push(elapsed);
        if (validAt !== undefined && elapsed >= validAt) {
            return { data: { status: "valid", certificate: "https://ca.example/cert/1" } };
        }
        return { data: { status: "processing" } };
    };
    return { client, queries };
}

describe("Client.waitForValidStatus 订单轮询窗口", () => {
    it("退避次数为 9 时，订单在第 110 秒变为 valid 能被查询到并返回", async () => {
        const clockRef: { current?: { elapsed: number } } = {};
        const { client, queries } = await createClient(9, clockRef, 110_000);

        const { result, clock } = await withSimulatedClock(async (clock) => {
            clockRef.current = clock;
            return await client.waitForValidStatus({ url: ORDER_URL });
        });

        assert.equal(result.status, "valid");
        assert.deepEqual(clock.delays, [5_000, 10_000, 20_000, 30_000, 30_000, 30_000]);
        assert.deepEqual(queries, [0, 5_000, 15_000, 35_000, 65_000, 95_000, 125_000]);
    });

    it("退避次数为 9 且一直 processing 时，累计等待 185 秒后抛错", async () => {
        const clockRef: { current?: { elapsed: number } } = {};
        const { client, queries } = await createClient(9, clockRef);

        const { clock } = await withSimulatedClock(async (clock) => {
            clockRef.current = clock;
            await assert.rejects(client.waitForValidStatus({ url: ORDER_URL }), /pending or processing/);
        });

        assert.equal(queries.length, 9);
        assert.equal(clock.elapsed, 185_000);
    });

    it("退避次数为 6（现状基线）且一直 processing 时，累计等待 95 秒后抛错", async () => {
        const clockRef: { current?: { elapsed: number } } = {};
        const { client, queries } = await createClient(6, clockRef);

        const { clock } = await withSimulatedClock(async (clock) => {
            clockRef.current = clock;
            await assert.rejects(client.waitForValidStatus({ url: ORDER_URL }), /pending or processing/);
        });

        assert.equal(queries.length, 6);
        assert.equal(clock.elapsed, 95_000);
    });
});

describe("Client 请求被颁发机构拒绝时的错误信息", () => {
    it("提交签发被拒绝时，错误保留颁发机构的原因，并带上 HTTP 状态码与问题类型", async () => {
        const client: any = new AcmeClient({
            directoryUrl: "https://ca.example/directory",
            accountKey: await createPrivateRsaKey(),
            accountUrl: "https://ca.example/acct/1",
            logger: { info: () => {} },
        });
        client.http.signedRequest = async () => ({
            status: 400,
            data: { type: "urn:ietf:params:acme:error:badCSR", detail: "Disallowed Key Usage: keyEncipherment" },
        });
        const order = { url: ORDER_URL, finalize: "https://ca.example/order/1/finalize" };

        await assert.rejects(client.finalizeOrder(order, "-----BEGIN CERTIFICATE REQUEST-----\nAA==\n-----END CERTIFICATE REQUEST-----"), (e: any) => {
            assert.equal(e.message, "Disallowed Key Usage: keyEncipherment");
            assert.equal(e.status, 400);
            assert.equal(e.type, "urn:ietf:params:acme:error:badCSR");
            return true;
        });
    });
});

describe("Client 订单变为 invalid 时的错误", () => {
    it("错误消息与以往一致，并带上订单 error 中颁发机构给出的问题类型", async () => {
        const client: any = new AcmeClient({
            directoryUrl: "https://ca.example/directory",
            accountKey: await createPrivateRsaKey(),
            backoffAttempts: 3,
            logger: { info: () => {} },
        });
        client.api.apiRequest = async () => ({
            data: { status: "invalid", error: { type: "urn:ietf:params:acme:error:badCSR", detail: "Key usage rejected" } },
        });

        await assert.rejects(client.waitForValidStatus({ url: ORDER_URL }), (e: any) => {
            assert.equal(e.message, "校验失败：Key usage rejected");
            assert.equal(e.type, "urn:ietf:params:acme:error:badCSR");
            return true;
        });
    });

    it("订单的 error 只有问题类型、没有说明时，消息用问题类型并带上 type", async () => {
        const client: any = new AcmeClient({
            directoryUrl: "https://ca.example/directory",
            accountKey: await createPrivateRsaKey(),
            backoffAttempts: 3,
            logger: { info: () => {} },
        });
        client.api.apiRequest = async () => ({
            data: { status: "invalid", error: { type: "urn:ietf:params:acme:error:badCSR" } },
        });

        await assert.rejects(client.waitForValidStatus({ url: ORDER_URL }), (e: any) => {
            assert.equal(e.message, "校验失败：urn:ietf:params:acme:error:badCSR");
            assert.equal(e.type, "urn:ietf:params:acme:error:badCSR");
            return true;
        });
    });
});
