import assert from "node:assert/strict";
import dnsSdk from "node:dns";
import { createChallengeFn, resolvePublicPinnedLookup, setWalkFromAuthoritative } from "./verify.js";

declare const describe: any;
declare const it: any;
declare const beforeEach: any;
declare const afterEach: any;

describe("dns-persist-01 本地校验", () => {
  const accountUri = "https://ca.example/acct/1";
  const fqdnRecord = `pki.goog; accounturi=${accountUri}`;
  const wildcardRecord = `${fqdnRecord}; policy=wildcard`;
  const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };
  const dns: any = dnsSdk.promises;
  const originResolveTxt = dns.resolveTxt;
  const originResolveCname = dns.resolveCname;
  // 每条TXT由一个或多个字符串组成，与 dns.resolveTxt 的返回结构一致
  let zone: Record<string, string[][]> = {};
  let queriedNames: string[] = [];

  beforeEach(() => {
    zone = {};
    queriedNames = [];
    setWalkFromAuthoritative(false);
    dns.resolveTxt = async (name: string) => {
      queriedNames.push(name);
      if (!zone[name]) {
        throw new Error("ENOTFOUND");
      }
      return zone[name];
    };
    dns.resolveCname = async () => [];
  });

  afterEach(() => {
    setWalkFromAuthoritative(true);
    dns.resolveTxt = originResolveTxt;
    dns.resolveCname = originResolveCname;
  });

  async function verify(domain: string, challenge: any = { expectedRecordValue: wildcardRecord }) {
    const { challenges } = createChallengeFn({ logger: silentLogger });
    // RFC 8555：泛域名授权的 identifier.value 不含 *. 前缀，由 wildcard 字段标识
    const wildcard = domain.startsWith("*.");
    const authz = { identifier: { type: "dns", value: domain.replace("*.", "") }, wildcard };
    return await challenges["dns-persist-01"](authz, { type: "dns-persist-01", ...challenge });
  }

  it("没有policy=wildcard的记录可用于同级FQDN，不能用于泛域名和子域名", async () => {
    zone["_validation-persist.example.com"] = [[fqdnRecord]];

    assert.equal(await verify("example.com"), true);
    await assert.rejects(() => verify("*.example.com"), /policy=wildcard/);
    await assert.rejects(() => verify("www.example.com"), /policy=wildcard/);
  });

  it("policy=wildcard的记录可用于同级、泛域名和各级子域名", async () => {
    zone["_validation-persist.example.com"] = [[wildcardRecord]];

    for (const domain of ["example.com", "*.example.com", "a.b.example.com", "*.a.b.example.com"]) {
      assert.equal(await verify(domain), true, domain);
    }
  });

  it("从同级开始逐级向上查询，匹配后停止", async () => {
    zone["_validation-persist.b.example.com"] = [[wildcardRecord]];
    zone["_validation-persist.example.com"] = [[wildcardRecord]];

    assert.equal(await verify("a.b.example.com"), true);
    assert.deepEqual(queriedNames, ["_validation-persist.a.b.example.com", "_validation-persist.b.example.com"]);
  });

  it("同级记录不满足泛域名要求时继续查找上级", async () => {
    zone["_validation-persist.www.example.com"] = [[fqdnRecord]];
    zone["_validation-persist.example.com"] = [[wildcardRecord]];

    assert.equal(await verify("*.www.example.com"), true);
  });

  it("多条TXT中任意一条满足即可，且支持分段字符串", async () => {
    zone["_validation-persist.example.com"] = [
      ["v=spf1 -all"],
      ["other.example; accounturi=https://other.example/acct/9; policy=wildcard"],
      ["pki.goog; policy=wildcard"],
      ["pki.goog;", ` accounturi=${accountUri};`, " policy=wildcard"],
    ];

    assert.equal(await verify("*.example.com"), true);
  });

  it("以挑战返回的签发方和账号为准", async () => {
    zone["_validation-persist.example.com"] = [[`second.example; accounturi=${accountUri}`]];
    const challenge = { "issuer-domain-names": ["first.example", "second.example"], accounturi: accountUri };

    assert.equal(await verify("example.com", challenge), true);
    await assert.rejects(() => verify("example.com", { ...challenge, accounturi: "https://ca.example/acct/2" }), /accounturi不匹配/);
  });
});

describe("challenge private network policy", () => {
  it("默认拒绝解析到私网/回环的本地名称", async () => {
    await assert.rejects(() => resolvePublicPinnedLookup("localhost"), /非公网地址/);
  });

  it("受控内网ACME可显式允许私网/回环目标", async () => {
    const lookup = await resolvePublicPinnedLookup("localhost", undefined, true);
    assert.equal(typeof lookup, "function");
  });
});
