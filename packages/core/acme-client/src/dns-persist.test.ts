import assert from "node:assert/strict";
import { getDnsPersistCandidateDomains, matchDnsPersistRecord } from "./dns-persist.js";

declare const describe: any;
declare const it: any;

describe("getDnsPersistCandidateDomains", () => {
  it("从域名自身逐级向上直到可注册主域名", () => {
    assert.deepEqual(getDnsPersistCandidateDomains("a.b.example.com"), ["a.b.example.com", "b.example.com", "example.com"]);
    assert.deepEqual(getDnsPersistCandidateDomains("example.com"), ["example.com"]);
  });

  it("泛域名从去掉通配符后的域名开始", () => {
    assert.deepEqual(getDnsPersistCandidateDomains("*.b.example.com"), ["b.example.com", "example.com"]);
  });

  it("不越过公共后缀", () => {
    assert.deepEqual(getDnsPersistCandidateDomains("www.example.co.uk"), ["www.example.co.uk", "example.co.uk"]);
  });

  it("无法识别可注册主域名时仅检查域名自身", () => {
    assert.deepEqual(getDnsPersistCandidateDomains("co.uk"), ["co.uk"]);
  });
});

// 规则依据 draft-ietf-acme-dns-persist-01 第4.1、9.2、9.3.1节与 RFC 8659 第4.2节
describe("matchDnsPersistRecord", () => {
  const accountUri = "https://ca.example/acct/Ab1";
  const now = 1_800_000_000;
  const match = (recordText: string) => matchDnsPersistRecord(recordText, { issuerDomainNames: ["ca.example", "pki.goog"], accountUri, now });

  const accepted: [string, string, boolean][] = [
    ["certd生成的标准格式", `pki.goog; accounturi=${accountUri}; policy=wildcard`, true],
    ["没有policy，仅对同级FQDN有效", `pki.goog; accounturi=${accountUri}`, false],
    ["未知policy值等同于没有policy", `pki.goog; accounturi=${accountUri}; policy=subdomain`, false],
    ["使用挑战提供的另一个签发方", `ca.example; accounturi=${accountUri}`, false],
    ["参数名、policy值不区分大小写", `pki.goog; AccountURI=${accountUri}; POLICY=WildCard`, true],
    ["空白可省略或增加，参数顺序任意", ` pki.goog;policy = wildcard ;\taccounturi=${accountUri} `, true],
    ["忽略未知参数", `pki.goog; accounturi=${accountUri}; note=a=b; policy=wildcard`, true],
    ["persistUntil当刻仍有效", `pki.goog; accounturi=${accountUri}; persistUntil=${now}`, false],
  ];
  for (const [title, recordText, coversSubdomains] of accepted) {
    it(`接受：${title}`, () => {
      assert.deepEqual(match(recordText), { matched: true, coversSubdomains });
    });
  }

  const rejected: [string, string, RegExp][] = [
    ["其他签发方", `other.example; accounturi=${accountUri}; policy=wildcard`, /签发方不匹配/],
    // 规范要求签发方使用小写且不带尾部点的规范形式，GTS 实测按原文精确比较
    ["签发方大小写不同", `PKI.GOOG; accounturi=${accountUri}`, /签发方不匹配/],
    ["签发方带尾部点", `pki.goog.; accounturi=${accountUri}`, /签发方不匹配/],
    ["其他账号", "pki.goog; accounturi=https://ca.example/acct/2; policy=wildcard", /accounturi不匹配/],
    ["accounturi仅大小写不同", `pki.goog; accounturi=${accountUri.toLowerCase()}`, /accounturi不匹配/],
    ["缺少accounturi", "pki.goog; policy=wildcard", /缺少accounturi/],
    ["已过期", `pki.goog; accounturi=${accountUri}; persistUntil=${now - 1}`, /已过期/],
    ["persistUntil不是整数时间戳", `pki.goog; accounturi=${accountUri}; persistUntil=2030-01-01`, /persistUntil格式错误/],
    ["重复参数（参数名不区分大小写）", `pki.goog; accounturi=${accountUri}; policy=wildcard; Policy=wildcard`, /重复参数/],
    ["参数不是tag=value", `pki.goog; accounturi=${accountUri}; wildcard`, /参数格式错误/],
    ["末尾多余分号", `pki.goog; accounturi=${accountUri};`, /参数格式错误/],
  ];
  for (const [title, recordText, reason] of rejected) {
    it(`拒绝：${title}`, () => {
      const result: any = match(recordText);
      assert.equal(result.matched, false);
      assert.match(result.reason, reason);
    });
  }
});
