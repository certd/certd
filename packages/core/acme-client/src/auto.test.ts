import assert from "node:assert/strict";
import auto from "./auto.js";
import { createCsr, createPrivateEcdsaKey, createPrivateRsaKey } from "./crypto/index.js";
import { HttpError } from "@certd/basic";

declare const describe: any;
declare const it: any;

describe("auto challenge status polling", () => {
    it("polls the authorization URL after completing a challenge", async () => {
        const [, csr] = await createCsr({ commonName: "example.com" }, await createPrivateRsaKey());
        const challenge = {
            type: "dns-01",
            url: "https://ca.example/chall/1",
            token: "token",
        };
        const authz = {
            status: "pending",
            identifier: { type: "dns", value: "example.com" },
            url: "https://ca.example/authz/1",
            challenges: [challenge],
        };
        const order = {
            status: "pending",
            url: "https://ca.example/order/1",
            finalize: "https://ca.example/order/1/finalize",
            authorizations: [authz.url],
        };
        const polledUrls: string[] = [];
        const originalSetTimeout = globalThis.setTimeout;

        (globalThis as any).setTimeout = (fn: (...args: any[]) => void) => originalSetTimeout(fn, 0);

        try {
            const certificate = await auto(
                {
                    logger: { info: () => {} },
                    sslProvider: "litessl",
                    getAccountUrl: () => "https://ca.example/acct/1",
                    createOrder: async () => order,
                    getAuthorizations: async () => [authz],
                    getChallengeKeyAuthorization: async () => "key-authorization",
                    verifyChallenge: async () => {},
                    completeChallenge: async () => ({ ...challenge, status: "processing" }),
                    waitForValidStatus: async (item: { url: string }) => {
                        polledUrls.push(item.url);
                        return { ...item, status: "valid" };
                    },
                    finalizeOrder: async () => ({ ...order, status: "valid", certificate: "https://ca.example/cert/1" }),
                    getCertificate: async () => "CERTIFICATE",
                } as any,
                {
                    csr,
                    termsOfServiceAgreed: true,
                    waitDnsDiffuseTime: 0,
                    challengeCreateFn: async (_authz: any, keyAuthorizationGetter: (challenge: any) => Promise<string>) => ({
                        challenge,
                        keyAuthorization: await keyAuthorizationGetter(challenge),
                    }),
                    challengeRemoveFn: async () => {},
                }
            );

            assert.equal(certificate, "CERTIFICATE");
            assert.deepEqual(polledUrls, [authz.url]);
        } finally {
            (globalThis as any).setTimeout = originalSetTimeout;
        }
    });
});

const authz = (domain: string, index: number, status = "valid", wildcard = false, challenges?: any[]) => ({
    status,
    identifier: { type: "dns", value: domain },
    url: `https://ca.example/authz/${index}`,
    wildcard,
    challenges: challenges ?? (status === "valid" ? [] : [{ type: "dns-01", url: `https://ca.example/chall/${index}`, token: `t-${index}` }]),
});

const rateLimitErr = (url: string, method: string) =>
    new HttpError({
        message: "Request failed with status code 429",
        name: "AxiosError",
        config: { url, method },
        response: { status: 429, headers: {}, data: { type: "urn:ietf:params:acme:error:rateLimited", detail: "FinalizeOrder rate exceeded for endpoint", status: 429 } },
    });

function createFakeClient(opts: { authorizations: any[]; orderStatus?: string; finalizeImpl?: (order: any, n: number) => Promise<any>; createOrderImpl?: () => Promise<any>; onGetAuthorizations?: () => void }) {
    const order = { status: opts.orderStatus || "ready", url: "https://ca.example/order/1", finalize: "https://ca.example/order/1/finalize", authorizations: opts.authorizations.map((i) => i.url) };
    const calls = { createOrder: 0, finalize: 0, deactivate: 0, events: [] as string[], finalizeUrls: [] as string[] };
    let finalized = false;
    const client: any = {
        logger: { info: () => {} },
        sslProvider: "awsacm",
        getAccountUrl: () => "https://ca.example/acct/1",
        createOrder: async () => { calls.createOrder++; calls.events.push("createOrder"); return opts.createOrderImpl ? await opts.createOrderImpl() : { ...order }; },
        getAuthorizations: async () => { calls.events.push("getAuthorizations"); opts.onGetAuthorizations?.(); return opts.authorizations; },
        getChallengeKeyAuthorization: async () => "key-authorization",
        verifyChallenge: async () => {},
        completeChallenge: async (c: any) => ({ ...c, status: "processing" }),
        deactivateAuthorization: async () => { calls.deactivate++; },
        waitForValidStatus: async (item: { url?: string }) => {
            if (!item.url) throw new Error("URL not found");
            calls.events.push(`wait:${item.url}`);
            if (item.url === order.url) return finalized ? { status: "valid", certificate: "https://ca.example/cert/1" } : { status: "ready", finalize: order.finalize };
            return { status: "valid" };
        },
        finalizeOrder: async (target: any) => {
            calls.finalize++;
            calls.events.push("finalize");
            calls.finalizeUrls.push(target.url);
            if (opts.finalizeImpl) await opts.finalizeImpl(target, calls.finalize);
            finalized = true;
            return { status: "processing", url: target.url, finalize: target.finalize };
        },
        async getCertificate(target: any) {
            if (target.status !== "valid" && target.status !== "ready") await this.waitForValidStatus(target);
            calls.events.push("getCertificate");
            return "CERTIFICATE";
        },
    };
    return { client, calls, order };
}

async function withRecordedTimers(fn: () => Promise<any>, onTimer?: (delay: number) => void) {
    const delays: number[] = [];
    const orig = globalThis.setTimeout;
    (globalThis as any).setTimeout = (cb: (...args: any[]) => void, delay?: number) => {
        delays.push(Number(delay));
        onTimer?.(Number(delay));
        return orig(cb, 0);
    };
    try {
        return { result: await fn(), delays };
    } finally {
        (globalThis as any).setTimeout = orig;
    }
}

let cachedCsrPromise: Promise<Buffer> | null = null;
const getSharedCsr = () => (cachedCsrPromise ??= createPrivateEcdsaKey("P-256").then((key) => createCsr({ commonName: "example.com" }, key).then(([, csr]) => csr)));
const isRetryWait = (delay: number) => delay >= 6000 && delay <= 9000;

async function runAuto(client: any, extra: Record<string, any> = {}, challengeCalls?: { count: number }) {
    return auto(client, {
        csr: await getSharedCsr(),
        termsOfServiceAgreed: true,
        challengeCreateFn: async (a: any, getKeyAuth: (c: any) => Promise<string>) => {
            if (challengeCalls) challengeCalls.count++;
            return { challenge: a.challenges[0], keyAuthorization: await getKeyAuth(a.challenges[0]) };
        },
        challengeRemoveFn: async () => {},
        ...extra,
    });
}

describe("auto 预验证、无待验证跳过与 finalize 限流重试", () => {
    const retryOpts = { maxRetries: 3, delayMs: 6000, jitterMs: 3000 };

    it("全部 valid 时跳过等待直接签发（含 skipChallengeVerification），pending 订单先等待 ready", async () => {
        for (const skipChallengeVerification of [false, true]) {
            const { client, calls, order } = createFakeClient({ authorizations: [authz("example.com", 1)] });
            const challengeCalls = { count: 0 };
            const { result, delays } = await withRecordedTimers(() => runAuto(client, { waitDnsDiffuseTime: 30, skipChallengeVerification }, challengeCalls));
            assert.equal(result, "CERTIFICATE");
            assert.equal(challengeCalls.count, 0);
            assert.deepEqual(calls.events, ["createOrder", "getAuthorizations", "finalize", `wait:${order.url}`, "getCertificate"]);
            assert.deepEqual(delays, []);
        }

        const pending = createFakeClient({ authorizations: [authz("example.com", 1)], orderStatus: "pending" });
        assert.equal((await withRecordedTimers(() => runAuto(pending.client))).result, "CERTIFICATE");
        assert.deepEqual(pending.calls.events, ["createOrder", "getAuthorizations", `wait:${pending.order.url}`, "finalize", `wait:${pending.order.url}`, "getCertificate"]);
        assert.deepEqual(pending.calls.finalizeUrls, [pending.order.url]);

        const controller = new AbortController();
        const cancelled = createFakeClient({ authorizations: [authz("example.com", 1)], onGetAuthorizations: () => controller.abort() });
        await assert.rejects(runAuto(cancelled.client, { signal: controller.signal }), { name: "CancelError" });
        assert.equal(cancelled.calls.finalize, 0);
    });

    it("混合 valid 与 pending 且未开启新选项时保持原有等待行为", async () => {
        const { client, calls } = createFakeClient({ authorizations: [authz("example.com", 1), authz("www.example.com", 2, "pending")], orderStatus: "pending" });
        const challengeCalls = { count: 0 };
        const { delays } = await withRecordedTimers(() => runAuto(client, { waitDnsDiffuseTime: 30 }, challengeCalls));
        assert.equal(challengeCalls.count, 1);
        assert.equal(calls.finalize, 1);
        assert.deepEqual(delays, [8_000, 1_000, 30_000, 4_000]);
    });

    it("requireValidAuthorizations 在存在未通过授权时立即失败，还原泛域名与 Unicode 并保留挑战原因", async () => {
        for (const [authzs, expected] of [
            [[authz("example.com", 1, "pending"), authz("www.example.com", 2, "pending")], ["example.com", "www.example.com"]],
            [[authz("example.com", 1), authz("www.example.com", 2, "pending")], ["www.example.com"]],
            [[authz("example.com", 1), authz("example.com", 2, "pending", true)], ["*.example.com"]],
        ] as const) {
            const { client, calls } = createFakeClient({ authorizations: [...authzs] });
            const challengeCalls = { count: 0 };
            const { delays } = await withRecordedTimers(() =>
                assert.rejects(runAuto(client, { requireValidAuthorizations: true }, challengeCalls), (err: any) => {
                    assert.equal(err.name, "AuthorizationNotValidError");
                    assert.deepEqual(err.domains, expected);
                    return true;
                })
            );
            assert.equal(challengeCalls.count + calls.deactivate + calls.finalize, 0);
            assert.deepEqual(delays, []);
        }

        const failed = authz("xn--fiqs8s.com", 2, "invalid", true, [
            { type: "dns-01", url: "https://ca.example/chall/2", token: "t-2", status: "invalid", error: { type: "urn:ietf:params:acme:error:dns", detail: "Missing CNAME" } },
            { type: "http-01", url: "https://ca.example/chall/3", token: "t-3", status: "invalid", error: {} },
        ]);
        const { client, calls } = createFakeClient({ authorizations: [authz("example.com", 1), failed] });
        await assert.rejects(runAuto(client, { requireValidAuthorizations: true }), (err: any) => {
            assert.deepEqual(err.domains, ["*.中国.com"]);
            assert.deepEqual(err.reasons, ["*.中国.com：Missing CNAME（urn:ietf:params:acme:error:dns）"]);
            assert.doesNotMatch(err.message, /xn--|undefined/);
            return true;
        });
        assert.equal(calls.finalize, 0);
    });

    it("finalize 429 重试：同订单重试成功（含反代）、3 次用尽抛专用错、等待期可取消、非 finalize POST 不重试", async () => {
        const retryOk = createFakeClient({
            authorizations: [authz("example.com", 1)],
            finalizeImpl: async (_t, n) => { if (n === 1) throw rateLimitErr("https://acm-proxy.example.com/order/1/finalize", "post"); },
        });
        const okRes = await withRecordedTimers(() => runAuto(retryOk.client, { finalizeRateLimitRetry: retryOpts }));
        assert.equal(okRes.result, "CERTIFICATE");
        assert.equal(retryOk.calls.createOrder, 1);
        assert.deepEqual(retryOk.calls.finalizeUrls, [retryOk.order.url, retryOk.order.url]);
        assert.equal(okRes.delays.length, 1);
        assert.ok(isRetryWait(okRes.delays[0]));

        const exhausted = createFakeClient({ authorizations: [authz("example.com", 1)], finalizeImpl: async (t) => { throw rateLimitErr(t.finalize, "post"); } });
        const exRes = await withRecordedTimers(() =>
            assert.rejects(runAuto(exhausted.client, { finalizeRateLimitRetry: retryOpts }), (err: any) => {
                assert.equal(err.name, "FinalizeRateLimitedError");
                assert.equal(err.retries, 3);
                assert.equal(err.type, "urn:ietf:params:acme:error:rateLimited");
                assert.ok(err.message.includes("FinalizeOrder rate exceeded for endpoint"));
                return true;
            })
        );
        assert.equal(exhausted.calls.createOrder, 1);
        assert.equal(exhausted.calls.finalize, 4);
        assert.equal(exRes.delays.filter(isRetryWait).length, 3);

        const controller = new AbortController();
        const aborted = createFakeClient({ authorizations: [authz("example.com", 1)], finalizeImpl: async (t) => { throw rateLimitErr(t.finalize, "post"); } });
        await withRecordedTimers(
            () => assert.rejects(runAuto(aborted.client, { signal: controller.signal, finalizeRateLimitRetry: retryOpts }), { name: "CancelError" }),
            (d) => { if (isRetryWait(d)) controller.abort(); }
        );
        assert.equal(aborted.calls.finalize, 1);

        for (const [opts, clientOpts, expectedFinalize] of [
            [{}, { finalizeImpl: async (t: any) => { throw rateLimitErr(t.finalize, "post"); } }, 1],
            [{ finalizeRateLimitRetry: retryOpts }, { createOrderImpl: async () => { throw rateLimitErr("https://ca.example/new-order", "post"); } }, 0],
            [{ finalizeRateLimitRetry: retryOpts }, { finalizeImpl: async () => { throw rateLimitErr("https://ca.example/new-nonce", "head"); } }, 1],
        ] as const) {
            const c = createFakeClient({ authorizations: [authz("example.com", 1)], ...clientOpts });
            const r = await withRecordedTimers(() => assert.rejects(runAuto(c.client, { ...opts }), (e: any) => e.status === 429 && e.name !== "FinalizeRateLimitedError"));
            assert.equal(c.calls.finalize, expectedFinalize);
            assert.deepEqual(r.delays, []);
        }
    });
});
