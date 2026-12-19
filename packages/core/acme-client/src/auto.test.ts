import assert from "node:assert/strict";
import auto from "./auto.js";
import { createCsr, createPrivateRsaKey } from "./crypto/index.js";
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

type FakeAuthz = {
    status: string;
    identifier: { type: string; value: string };
    url: string;
    wildcard?: boolean;
    challenges: any[];
};

function validAuthz(domain: string, index: number, wildcard = false): FakeAuthz {
    return {
        status: "valid",
        identifier: { type: "dns", value: domain },
        url: `https://ca.example/authz/${index}`,
        wildcard,
        challenges: [],
    };
}

function pendingAuthz(domain: string, index: number, wildcard = false): FakeAuthz {
    return {
        status: "pending",
        identifier: { type: "dns", value: domain },
        url: `https://ca.example/authz/${index}`,
        wildcard,
        challenges: [{ type: "dns-01", url: `https://ca.example/chall/${index}`, token: `token-${index}` }],
    };
}

function createRateLimitError(url: string, method: string) {
    // 与 acme-client 的 axios 拦截器一致：429 以 @certd/basic 的 HttpError 抛出，请求方法为小写
    return new HttpError({
        message: "Request failed with status code 429",
        name: "AxiosError",
        code: "ERR_BAD_REQUEST",
        config: { url, method },
        response: {
            status: 429,
            statusText: "Too Many Requests",
            headers: {},
            data: { type: "urn:ietf:params:acme:error:rateLimited", detail: "FinalizeOrder rate exceeded for endpoint", status: 429 },
        },
    });
}

/**
 * 假 client：记录调用顺序与参数；waitForValidStatus 像真实实现一样只返回响应正文（不带 url），
 * finalizeOrder 像真实实现一样在返回值上补回订单 url
 */
function createFakeClient(opts: {
    authorizations: FakeAuthz[];
    orderStatus?: string;
    finalizeImpl?: (order: any, callIndex: number) => Promise<any>;
    createOrderImpl?: () => Promise<any>;
    onGetAuthorizations?: () => void;
}) {
    const order = {
        status: opts.orderStatus || "ready",
        url: "https://ca.example/order/1",
        finalize: "https://ca.example/order/1/finalize",
        authorizations: opts.authorizations.map((item) => item.url),
    };
    const calls = {
        createOrder: 0,
        finalize: 0,
        deactivate: 0,
        events: [] as string[],
        finalizeOrderUrls: [] as string[],
        polledUrls: [] as string[],
    };
    let finalized = false;
    const client: any = {
        logger: { info: () => {} },
        sslProvider: "awsacm",
        getAccountUrl: () => "https://ca.example/acct/1",
        createOrder: async () => {
            calls.createOrder++;
            calls.events.push("createOrder");
            if (opts.createOrderImpl) {
                return await opts.createOrderImpl();
            }
            return { ...order };
        },
        getAuthorizations: async () => {
            calls.events.push("getAuthorizations");
            opts.onGetAuthorizations?.();
            return opts.authorizations;
        },
        getChallengeKeyAuthorization: async () => "key-authorization",
        verifyChallenge: async () => {},
        completeChallenge: async (challenge: any) => ({ ...challenge, status: "processing" }),
        deactivateAuthorization: async () => {
            calls.deactivate++;
        },
        waitForValidStatus: async (item: { url?: string }) => {
            if (!item.url) {
                throw new Error("Unable to verify status of item, URL not found");
            }
            calls.polledUrls.push(item.url);
            calls.events.push(`wait:${item.url}`);
            if (item.url === order.url) {
                if (finalized) {
                    return { status: "valid", certificate: "https://ca.example/cert/1" };
                }
                return { status: "ready", finalize: order.finalize };
            }
            return { status: "valid" };
        },
        finalizeOrder: async (target: any) => {
            calls.finalize++;
            calls.events.push("finalize");
            calls.finalizeOrderUrls.push(target.url);
            if (opts.finalizeImpl) {
                await opts.finalizeImpl(target, calls.finalize);
            }
            finalized = true;
            return { status: "processing", url: target.url, finalize: target.finalize };
        },
        async getCertificate(target: any) {
            let current = target;
            if (current.status !== "valid" && current.status !== "ready") {
                current = await this.waitForValidStatus(target);
            }
            calls.events.push("getCertificate");
            return "CERTIFICATE";
        },
    };
    return { client, calls, order };
}

async function withRecordedTimers<T>(fn: (delays: number[]) => Promise<T>, onTimer?: (delay: number) => void): Promise<T> {
    const delays: number[] = [];
    const originalSetTimeout = globalThis.setTimeout;
    (globalThis as any).setTimeout = (callback: (...args: any[]) => void, delay?: number) => {
        delays.push(Number(delay));
        onTimer?.(Number(delay));
        return originalSetTimeout(callback, 0);
    };
    try {
        return await fn(delays);
    } finally {
        (globalThis as any).setTimeout = originalSetTimeout;
    }
}

async function runAuto(client: any, extra: Record<string, any>, challengeCalls?: { count: number }) {
    const [, csr] = await createCsr({ commonName: "example.com" }, await createPrivateRsaKey());
    return await auto(client, {
        csr,
        termsOfServiceAgreed: true,
        challengeCreateFn: async (_authz: any, keyAuthorizationGetter: (challenge: any) => Promise<string>) => {
            if (challengeCalls) {
                challengeCalls.count++;
            }
            const challenge = _authz.challenges[0];
            return { challenge, keyAuthorization: await keyAuthorizationGetter(challenge) };
        },
        challengeRemoveFn: async () => {},
        ...extra,
    });
}

function isRateLimitRetryWait(delay: number) {
    return delay >= 6000 && delay <= 9000;
}

describe("auto 无待验证授权", () => {
    for (const skipChallengeVerification of [false, true]) {
        it(`全部授权为 valid 时不创建挑战、不等待解析生效，直接提交签发（skipChallengeVerification=${skipChallengeVerification}）`, async () => {
            const { client, calls } = createFakeClient({ authorizations: [validAuthz("example.com", 1)] });
            const challengeCalls = { count: 0 };

            const { certificate, delays } = await withRecordedTimers(async (recorded) => ({
                certificate: await runAuto(client, { waitDnsDiffuseTime: 30, skipChallengeVerification }, challengeCalls),
                delays: recorded,
            }));

            assert.equal(certificate, "CERTIFICATE");
            assert.equal(challengeCalls.count, 0);
            assert.equal(calls.finalize, 1);
            assert.ok(!delays.includes(30_000), `不应等待解析生效：${delays}`);
            assert.ok(!delays.includes(60_000), `不应固定等待60秒：${delays}`);
            assert.deepEqual(delays, []);
        });
    }

    it("取得授权后、提交签发前取消时以 CancelError 结束，不提交签发", async () => {
        const controller = new AbortController();
        const { client, calls } = createFakeClient({
            authorizations: [validAuthz("example.com", 1)],
            onGetAuthorizations: () => controller.abort(),
        });

        await withRecordedTimers(async () => {
            await assert.rejects(runAuto(client, { signal: controller.signal }), (error: any) => {
                assert.equal(error.name, "CancelError");
                return true;
            });
        });
        assert.equal(calls.finalize, 0);
    });

    it("全部授权为 valid 但订单为 pending 时，先查询到 ready 再提交签发，并沿用原订单地址", async () => {
        const { client, calls, order } = createFakeClient({ authorizations: [validAuthz("example.com", 1)], orderStatus: "pending" });

        const certificate = await withRecordedTimers(async () => await runAuto(client, {}));

        assert.equal(certificate, "CERTIFICATE");
        assert.deepEqual(calls.events, ["createOrder", "getAuthorizations", `wait:${order.url}`, "finalize", `wait:${order.url}`, "getCertificate"]);
        assert.deepEqual(calls.finalizeOrderUrls, [order.url]);
        assert.deepEqual(calls.polledUrls, [order.url, order.url]);
    });

    it("全部授权为 valid 且订单已是 ready 时，提交签发前不多发查询", async () => {
        const { client, calls, order } = createFakeClient({ authorizations: [validAuthz("example.com", 1)], orderStatus: "ready" });

        await withRecordedTimers(async () => await runAuto(client, {}));

        assert.deepEqual(calls.events, ["createOrder", "getAuthorizations", "finalize", `wait:${order.url}`, "getCertificate"]);
        assert.deepEqual(calls.finalizeOrderUrls, [order.url]);
    });

    it("一个 valid、一个 pending 且未开启新选项时，等待行为与现状一致", async () => {
        const { client, calls } = createFakeClient({
            authorizations: [validAuthz("example.com", 1), pendingAuthz("www.example.com", 2)],
            orderStatus: "pending",
        });
        const challengeCalls = { count: 0 };

        const delays = await withRecordedTimers(async (recorded) => {
            await runAuto(client, { waitDnsDiffuseTime: 30 }, challengeCalls);
            return recorded;
        });

        assert.equal(challengeCalls.count, 1);
        assert.equal(calls.finalize, 1);
        // 启动挑战后等待8秒、本地校验间隔1秒、等待解析生效30秒、请求验证间隔4秒
        assert.deepEqual(delays, [8_000, 1_000, 30_000, 4_000]);
    });
});

describe("auto 要求全部授权已 valid", () => {
    const cases = [
        { name: "授权全为 pending", authorizations: [pendingAuthz("example.com", 1), pendingAuthz("www.example.com", 2)], expected: ["example.com", "www.example.com"] },
        { name: "一个 valid 一个 pending", authorizations: [validAuthz("example.com", 1), pendingAuthz("www.example.com", 2)], expected: ["www.example.com"] },
        { name: "根域名 valid 而泛域名 pending", authorizations: [validAuthz("example.com", 1), pendingAuthz("example.com", 2, true)], expected: ["*.example.com"] },
    ];
    for (const item of cases) {
        it(`${item.name}时立即抛出带未通过域名列表的专用错误`, async () => {
            const { client, calls } = createFakeClient({ authorizations: item.authorizations });
            const challengeCalls = { count: 0 };
            const unhandled: any[] = [];
            const onUnhandled = (reason: any) => unhandled.push(reason);
            process.on("unhandledRejection", onUnhandled);
            try {
                const delays = await withRecordedTimers(async (recorded) => {
                    await assert.rejects(runAuto(client, { requireValidAuthorizations: true }, challengeCalls), (error: any) => {
                        assert.equal(error.name, "AuthorizationNotValidError");
                        assert.deepEqual(error.domains, item.expected);
                        for (const domain of item.expected) {
                            assert.ok(error.message.includes(domain));
                        }
                        return true;
                    });
                    return recorded;
                });
                await new Promise((resolve) => setImmediate(resolve));

                assert.equal(challengeCalls.count, 0);
                assert.equal(calls.deactivate, 0);
                assert.equal(calls.finalize, 0);
                assert.deepEqual(delays, []);
                assert.deepEqual(unhandled, []);
            } finally {
                process.off("unhandledRejection", onUnhandled);
            }
        });
    }
});

describe("auto 未通过授权的原因", () => {
    it("未通过的授权带有挑战错误时，专用错误保留颁发机构给出的说明与问题类型", async () => {
        const failed = pendingAuthz("example.com", 2, true);
        failed.status = "invalid";
        failed.challenges = [
            { type: "dns-01", url: "https://ca.example/chall/2", token: "token-2", status: "invalid", error: { type: "urn:ietf:params:acme:error:dns", detail: "Missing CNAME at _test.example.com" } },
        ];
        const { client, calls } = createFakeClient({ authorizations: [validAuthz("example.com", 1), failed] });

        await assert.rejects(runAuto(client, { requireValidAuthorizations: true }), (error: any) => {
            assert.equal(error.name, "AuthorizationNotValidError");
            assert.deepEqual(error.domains, ["*.example.com"]);
            assert.deepEqual(error.reasons, ["*.example.com：Missing CNAME at _test.example.com（urn:ietf:params:acme:error:dns）"]);
            assert.ok(error.message.includes("Missing CNAME at _test.example.com（urn:ietf:params:acme:error:dns）"), error.message);
            return true;
        });
        assert.equal(calls.finalize, 0);
    });

    it("国际化域名在错误中按 Unicode 列出，挑战的 error 为空对象时不计入原因", async () => {
        const failed = pendingAuthz("xn--fiqs8s.com", 2, true);
        failed.status = "invalid";
        failed.challenges = [
            { type: "dns-01", url: "https://ca.example/chall/2", token: "token-2", status: "invalid", error: { type: "urn:ietf:params:acme:error:dns", detail: "Missing CNAME" } },
            { type: "http-01", url: "https://ca.example/chall/3", token: "token-3", status: "invalid", error: {} },
        ];
        const { client } = createFakeClient({ authorizations: [failed] });

        await assert.rejects(runAuto(client, { requireValidAuthorizations: true }), (error: any) => {
            assert.deepEqual(error.domains, ["*.中国.com"]);
            assert.deepEqual(error.reasons, ["*.中国.com：Missing CNAME（urn:ietf:params:acme:error:dns）"]);
            assert.doesNotMatch(error.message, /xn--|undefined/);
            return true;
        });
    });
});

describe("auto 提交签发被限流时重试", () => {
    const retryOptions = { maxRetries: 3, delayMs: 6000, jitterMs: 3000 };

    it("第一次 429、第二次成功时在同一订单上重试并拿到证书", async () => {
        const { client, calls, order } = createFakeClient({
            authorizations: [validAuthz("example.com", 1)],
            finalizeImpl: async (target, callIndex) => {
                if (callIndex === 1) {
                    throw createRateLimitError(target.finalize, "post");
                }
            },
        });

        const { certificate, delays } = await withRecordedTimers(async (recorded) => ({
            certificate: await runAuto(client, { finalizeRateLimitRetry: retryOptions }),
            delays: recorded,
        }));

        assert.equal(certificate, "CERTIFICATE");
        assert.equal(calls.createOrder, 1);
        assert.equal(calls.finalize, 2);
        assert.deepEqual(calls.finalizeOrderUrls, [order.url, order.url]);
        assert.equal(delays.length, 1);
        assert.ok(isRateLimitRetryWait(delays[0]), `重试等待应在6-9秒之间：${delays}`);
    });

    it("连续 429 时重试 3 次后抛出专用错误，信息包含响应正文中的 detail", async () => {
        const { client, calls } = createFakeClient({
            authorizations: [validAuthz("example.com", 1)],
            finalizeImpl: async (target) => {
                throw createRateLimitError(target.finalize, "post");
            },
        });

        const delays = await withRecordedTimers(async (recorded) => {
            await assert.rejects(runAuto(client, { finalizeRateLimitRetry: retryOptions }), (error: any) => {
                assert.equal(error.name, "FinalizeRateLimitedError");
                assert.equal(error.retries, 3);
                assert.match(error.message, /限流/);
                assert.match(error.message, /3/);
                assert.ok(error.message.includes("FinalizeOrder rate exceeded for endpoint"), error.message);
                assert.equal(error.type, "urn:ietf:params:acme:error:rateLimited");
                return true;
            });
            return recorded;
        });

        assert.equal(calls.createOrder, 1);
        assert.equal(calls.finalize, 4);
        assert.equal(delays.filter(isRateLimitRetryWait).length, 3);
    });

    it("等待重试期间取消时以 CancelError 结束，不再提交签发", async () => {
        const controller = new AbortController();
        const { client, calls } = createFakeClient({
            authorizations: [validAuthz("example.com", 1)],
            finalizeImpl: async (target) => {
                throw createRateLimitError(target.finalize, "post");
            },
        });

        await withRecordedTimers(
            async () => {
                await assert.rejects(runAuto(client, { signal: controller.signal, finalizeRateLimitRetry: retryOptions }), (error: any) => {
                    assert.equal(error.name, "CancelError");
                    return true;
                });
            },
            (delay) => {
                if (isRateLimitRetryWait(delay)) {
                    controller.abort();
                }
            }
        );
        assert.equal(calls.finalize, 1);
    });

    it("未开启重试选项时 429 立即抛出", async () => {
        const { client, calls } = createFakeClient({
            authorizations: [validAuthz("example.com", 1)],
            finalizeImpl: async (target) => {
                throw createRateLimitError(target.finalize, "post");
            },
        });

        const delays = await withRecordedTimers(async (recorded) => {
            await assert.rejects(runAuto(client, {}), (error: any) => {
                assert.equal(error.status, 429);
                return true;
            });
            return recorded;
        });

        assert.equal(calls.finalize, 1);
        assert.deepEqual(delays, []);
    });

    it("下单请求返回 429 时不触发提交签发重试", async () => {
        const { client, calls } = createFakeClient({
            authorizations: [validAuthz("example.com", 1)],
            createOrderImpl: async () => {
                throw createRateLimitError("https://ca.example/new-order", "post");
            },
        });

        const delays = await withRecordedTimers(async (recorded) => {
            await assert.rejects(runAuto(client, { finalizeRateLimitRetry: retryOptions }), (error: any) => {
                assert.equal(error.status, 429);
                return true;
            });
            return recorded;
        });

        assert.equal(calls.createOrder, 1);
        assert.equal(calls.finalize, 0);
        assert.deepEqual(delays, []);
    });

    it("提交签发内部取 nonce 的 HEAD 请求返回 429 时不触发重试", async () => {
        const { client, calls } = createFakeClient({
            authorizations: [validAuthz("example.com", 1)],
            finalizeImpl: async () => {
                throw createRateLimitError("https://ca.example/new-nonce", "head");
            },
        });

        const delays = await withRecordedTimers(async (recorded) => {
            await assert.rejects(runAuto(client, { finalizeRateLimitRetry: retryOptions }), (error: any) => {
                assert.equal(error.status, 429);
                assert.notEqual(error.name, "FinalizeRateLimitedError");
                return true;
            });
            return recorded;
        });

        assert.equal(calls.finalize, 1);
        assert.equal(delays.filter(isRateLimitRetryWait).length, 0);
    });

    it("启用反向代理时，finalize 的 429 记录的是映射后的地址，仍在同一订单上重试成功", async () => {
        const { client, calls, order } = createFakeClient({
            authorizations: [validAuthz("example.com", 1)],
            finalizeImpl: async (_target, callIndex) => {
                if (callIndex === 1) {
                    throw createRateLimitError("https://acm-proxy.example.com/order/1/finalize", "post");
                }
            },
        });

        const certificate = await withRecordedTimers(async () => await runAuto(client, { finalizeRateLimitRetry: retryOptions }));

        assert.equal(certificate, "CERTIFICATE");
        assert.equal(calls.createOrder, 1);
        assert.deepEqual(calls.finalizeOrderUrls, [order.url, order.url]);
    });
});
