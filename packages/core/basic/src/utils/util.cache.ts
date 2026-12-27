// LRUCache

import { LRUCache } from "lru-cache";

/**
 * 进程内LRU缓存，额外提供同步原子 take。
 * take 在同一进程内通过无await的 get+delete 一次性取走值，调用方不得再使用普通 GET+DELETE 代替。
 * 多实例部署时该原子性仅在单进程内成立；跨进程需共享缓存提供 GETDEL/Lua 等原生原子操作。
 */
export class AtomicLruCache<K extends {}, V extends {}> extends LRUCache<K, V> {
  take(key: K): V | undefined {
    const value = this.get(key);
    if (value !== undefined) {
      this.delete(key);
    }
    return value;
  }

  /** 同步 compare-and-set：同一进程内不存在 await 窗口，最多一个调用成功。 */
  setIfAbsent(key: K, value: V, options?: { ttl?: number }): boolean {
    if (this.has(key)) {
      return false;
    }
    this.set(key, value, options);
    return true;
  }

  /** 同步原子自增：同一进程内不会丢失并发增量。 */
  increment(key: K, options: { ttl?: number }, delta = 1): number {
    const next = Number(this.get(key) || 0) + delta;
    this.set(key, next as unknown as V, options);
    return next;
  }
}

export const cache = new AtomicLruCache<string, any>({
  max: 1000,
  ttl: 1000 * 60 * 10,
});

export class SecurityCacheCapacityError extends Error {
  code?: number;
  constructor(message = "安全缓存容量已满") {
    super(message);
    this.name = "SecurityCacheCapacityError";
  }
}

export class LocalCache<V = any> {
  cache: Map<string, { value: V; expiresAt: number }>;
  private maxEntries: number;
  constructor(opts: { clearInterval?: number; max?: number } = {}) {
    this.cache = new Map();
    this.maxEntries = opts.max ?? Infinity;
    const intervalId = setInterval(
      () => {
        this.clearExpires();
      },
      opts.clearInterval ?? 5 * 60 * 1000
    );
    intervalId.unref?.();
  }

  private ensureCapacity(key: string) {
    if (this.maxEntries === Infinity || this.get(key) !== undefined) {
      return;
    }
    if (this.cache.size < this.maxEntries) {
      return;
    }
    this.clearExpires();
    if (this.cache.size >= this.maxEntries) {
      throw new SecurityCacheCapacityError();
    }
  }

  get(key: string): V | undefined {
    const entry = this.cache.get(key);
    if (!entry) {
      return undefined;
    }

    // 检查是否过期
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }

    return entry.value;
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  private resolveTtl(ttl?: number | { ttl?: number }) {
    if (typeof ttl === "number") {
      return ttl;
    }
    return ttl?.ttl ?? 300000;
  }

  set(key: string, value: V, ttl?: number | { ttl?: number }) {
    this.ensureCapacity(key);
    // 默认5分钟 (300000毫秒)
    this.cache.set(key, {
      value,
      expiresAt: Date.now() + this.resolveTtl(ttl),
    });
  }

  delete(key: string): boolean {
    return this.cache.delete(key);
  }

  /** 同步 get+delete：同一进程内最多一个调用取得值。 */
  take(key: string): V | undefined {
    const value = this.get(key);
    if (value !== undefined) {
      this.cache.delete(key);
    }
    return value;
  }

  /** 同步 compare-and-set：同一进程内最多一个调用成功。 */
  setIfAbsent(key: string, value: V, ttl?: number | { ttl?: number }): boolean {
    if (this.has(key)) {
      return false;
    }
    this.set(key, value, ttl);
    return true;
  }

  /** 同步原子自增，返回值包含本次增量。 */
  increment(key: string, ttl?: number | { ttl?: number }, delta = 1): number {
    const next = Number(this.get(key) || 0) + delta;
    this.set(key, next as unknown as V, ttl);
    return next;
  }

  /** 同步原子自减；计数归零时删除key。 */
  decrement(key: string): number {
    const entry = this.cache.get(key);
    if (!entry || Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return 0;
    }
    const next = Number(entry.value) - 1;
    if (next <= 0) {
      this.cache.delete(key);
      return 0;
    }
    entry.value = next as unknown as V;
    return next;
  }

  getRemainingTTL(key: string): number {
    const entry = this.cache.get(key);
    if (!entry) {
      return 0;
    }
    const remaining = entry.expiresAt - Date.now();
    if (remaining <= 0) {
      this.cache.delete(key);
      return 0;
    }
    return remaining;
  }

  clear() {
    this.cache.clear();
  }

  clearExpires() {
    for (const [key, entry] of this.cache) {
      if (entry.expiresAt < Date.now()) {
        this.cache.delete(key);
      }
    }
  }
}

export interface CachePartitionConfig {
  prefix: string;
  max: number;
}

/** 按前缀分区容量，避免单一攻击面耗尽全局安全缓存导致其他认证功能不可用。 */
export class PartitionedLocalCache<V = any> {
  private partitions: { prefix: string; store: LocalCache<V> }[];
  private defaultStore: LocalCache<V>;

  constructor(opts: { partitions: CachePartitionConfig[]; defaultMax: number; clearInterval?: number }) {
    this.partitions = opts.partitions
      .map(item => ({
        prefix: item.prefix,
        store: new LocalCache<V>({ max: item.max, clearInterval: opts.clearInterval }),
      }))
      .sort((a, b) => b.prefix.length - a.prefix.length);
    this.defaultStore = new LocalCache<V>({ max: opts.defaultMax, clearInterval: opts.clearInterval });
  }

  private resolve(key: string) {
    const partition = this.partitions.find(item => key.startsWith(item.prefix));
    return partition?.store ?? this.defaultStore;
  }

  get(key: string): V | undefined {
    return this.resolve(key).get(key);
  }

  has(key: string): boolean {
    return this.resolve(key).has(key);
  }

  set(key: string, value: V, ttl?: number | { ttl?: number }) {
    this.resolve(key).set(key, value, ttl);
  }

  delete(key: string): boolean {
    return this.resolve(key).delete(key);
  }

  take(key: string): V | undefined {
    return this.resolve(key).take(key);
  }

  setIfAbsent(key: string, value: V, ttl?: number | { ttl?: number }): boolean {
    return this.resolve(key).setIfAbsent(key, value, ttl);
  }

  increment(key: string, ttl?: number | { ttl?: number }, delta = 1): number {
    return this.resolve(key).increment(key, ttl, delta);
  }

  decrement(key: string): number {
    return this.resolve(key).decrement(key);
  }

  getRemainingTTL(key: string): number {
    return this.resolve(key).getRemainingTTL(key);
  }

  clear() {
    this.partitions.forEach(item => item.store.clear());
    this.defaultStore.clear();
  }

  clearExpires() {
    this.partitions.forEach(item => item.store.clearExpires());
    this.defaultStore.clearExpires();
  }
}

/**
 * 认证安全状态专用存储：
 * - 不参与普通业务 LRU 的容量淘汰，只按 TTL 清理，避免 TOTP 防重放/登录二次验证会话被提前驱逐。
 * - 按用途分区设置上限，满载时拒绝新key（SecurityCacheCapacityError），不淘汰仍然有效的认证状态。
 * - 不参与普通业务 LRU 的容量淘汰，只按 TTL 清理，避免 Passkey Challenge/注册令牌被提前驱逐。
 * - 按用途分区设置上限，满载时拒绝新key（SecurityCacheCapacityError），不淘汰仍然有效的认证状态。
 * - 分区避免单一攻击面占满全局容量，导致 Passkey Challenge/敏感操作令牌不可用。
 * - 当前为进程内 Map，take/setIfAbsent/increment 的原子性仅在单进程内成立。
 * - 多实例部署时各实例状态不共享，当前版本要求认证服务单实例运行；
 *   共享实现需由 Redis GETDEL/Lua 等提供跨进程原子语义。
 */
export const securityCache = new PartitionedLocalCache<any>({
  clearInterval: 60 * 1000,
  defaultMax: 2000,
  partitions: [
    { prefix: "login_2fa_code:", max: 5000 },
    { prefix: "two_factor_", max: 8000 },
    { prefix: "passkey:authentication:login:", max: 6000 },
    { prefix: "passkey:authentication:login2fa:", max: 5000 },
    { prefix: "passkey:authentication:secretAccess:", max: 3000 },
    { prefix: "passkey:registration:", max: 3000 },
    { prefix: "passkey_registration_token:", max: 2000 },
    { prefix: "passkey_rate:", max: 6000 },
    { prefix: "login:password-bruteforce:", max: 5000 },
    { prefix: "secret_access_2fa", max: 3000 },
  ],
});
