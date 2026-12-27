import assert from "node:assert/strict";
import { AtomicLruCache, LocalCache, PartitionedLocalCache, SecurityCacheCapacityError, cache, securityCache } from "./util.cache.js";

describe("AtomicLruCache.take", () => {
  it("一次性取走值并删除，第二次返回undefined", () => {
    const cache = new AtomicLruCache<string, number>({ max: 10, ttl: 60000 });
    cache.set("k", 1);
    assert.equal(cache.take("k"), 1);
    assert.equal(cache.take("k"), undefined);
    assert.equal(cache.get("k"), undefined);
  });

  it("不存在或已过期时返回undefined", async () => {
    const cache = new AtomicLruCache<string, number>({ max: 10, ttl: 20 });
    assert.equal(cache.take("missing"), undefined);
    cache.set("k", 1, { ttl: 20 });
    await new Promise(resolve => setTimeout(resolve, 35));
    assert.equal(cache.take("k"), undefined);
  });
});


describe("AtomicLruCache atomic operations", () => {
  it("setIfAbsent同进程内最多成功一次", () => {
    const cache = new AtomicLruCache<string, number>({ max: 10, ttl: 60000 });
    assert.equal(cache.setIfAbsent("k", 1), true);
    assert.equal(cache.setIfAbsent("k", 2), false);
    assert.equal(cache.get("k"), 1);
  });

  it("increment并发同步调用不会丢失计数", () => {
    const cache = new AtomicLruCache<string, number>({ max: 10, ttl: 60000 });
    for (let i = 0; i < 5; i++) {
      cache.increment("f", { ttl: 60000 });
    }
    assert.equal(cache.get("f"), 5);
  });
});

describe("LocalCache security state operations", () => {
  it("take、setIfAbsent、increment 保持单进程原子语义", () => {
    const store = new LocalCache<any>();
    assert.equal(store.setIfAbsent("code", 1, 60000), true);
    assert.equal(store.setIfAbsent("code", 2, 60000), false);
    assert.equal(store.take("code"), 1);
    assert.equal(store.take("code"), undefined);

    for (let i = 0; i < 5; i++) {
      store.increment("fail", 60000);
    }
    assert.equal(store.get("fail"), 5);
    assert.ok(store.getRemainingTTL("fail") > 0);
  });

  it("达到容量上限后拒绝新key且不淘汰有效状态", () => {
    const store = new LocalCache<number>({ max: 2, clearInterval: 60 * 60 * 1000 });
    store.set("a", 1, 60000);
    store.set("b", 2, 60000);
    assert.throws(() => store.set("c", 3, 60000), SecurityCacheCapacityError);
    assert.equal(store.get("a"), 1);
    assert.equal(store.get("b"), 2);

    // 已有key更新不受容量限制
    store.set("a", 9, 60000);
    assert.equal(store.get("a"), 9);

    // 删除后释放容量
    store.delete("b");
    store.set("c", 3, 60000);
    assert.equal(store.get("c"), 3);
  });

  it("容量满时过期清理后允许继续写入", async () => {
    const store = new LocalCache<number>({ max: 1, clearInterval: 60 * 60 * 1000 });
    store.set("expired", 1, 20);
    await new Promise(resolve => setTimeout(resolve, 35));
    store.set("next", 2, 60000);
    assert.equal(store.get("next"), 2);
    assert.equal(store.get("expired"), undefined);
  });

  it("分区容量互不影响，避免单一状态占满全局额度", () => {
    const store = new PartitionedLocalCache<number>({
      defaultMax: 1,
      clearInterval: 60 * 60 * 1000,
      partitions: [
        { prefix: "challenge:", max: 1 },
        { prefix: "totp:", max: 1 },
      ],
    });
    store.set("challenge:1", 1, 60000);
    assert.throws(() => store.set("challenge:2", 2, 60000), SecurityCacheCapacityError);
    store.set("totp:1", 3, 60000);
    assert.equal(store.get("totp:1"), 3);
  });

  it("TOTP分区耗尽时拒绝新状态且保留已有防重放记录", () => {
    const store = new PartitionedLocalCache<number>({
      defaultMax: 1,
      clearInterval: 60 * 60 * 1000,
      partitions: [{ prefix: "two_factor_", max: 1 }],
    });
    store.set("two_factor_used_code:1:123456", 1, 60000);
    assert.throws(() => store.set("two_factor_used_code:2:654321", 2, 60000), SecurityCacheCapacityError);
    assert.equal(store.get("two_factor_used_code:1:123456"), 1);
  });
  it("Passkey Challenge分区耗尽时拒绝新Challenge且保留已有Challenge", () => {
    const store = new PartitionedLocalCache<number>({
      defaultMax: 1,
      clearInterval: 60 * 60 * 1000,
      partitions: [{ prefix: "passkey:authentication:login:", max: 1 }],
    });
    store.set("passkey:authentication:login:challenge-1", 1, 60000);
    assert.throws(() => store.set("passkey:authentication:login:challenge-2", 2, 60000), SecurityCacheCapacityError);
    assert.equal(store.get("passkey:authentication:login:challenge-1"), 1);
  });

  it("大量不同key压力下不静默丢失已有安全状态", () => {
    const store = new LocalCache<number>({ max: 100, clearInterval: 60 * 60 * 1000 });
    for (let i = 0; i < 100; i++) {
      store.set(`key-${i}`, i, 60000);
    }
    assert.throws(() => store.set("overflow", 1, 60000), SecurityCacheCapacityError);
    assert.equal(store.get("key-0"), 0);
    assert.equal(store.get("key-99"), 99);
  });

  it("普通LRU容量淘汰不会删除安全状态", () => {
    securityCache.set("unit:security-state", "challenge", 60000);
    for (let i = 0; i < 1100; i++) {
      cache.set(`unit:business-cache:${i}`, i, { ttl: 60000 });
    }
    assert.equal(securityCache.get("unit:security-state"), "challenge");
    assert.equal(cache.get("unit:business-cache:0"), undefined, "普通缓存应已发生容量淘汰");
    securityCache.delete("unit:security-state");
  });
});
