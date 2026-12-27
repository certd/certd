import assert from "node:assert/strict";
import dnsSdk from "node:dns";
import { createChallengeFn, setWalkFromAuthoritative } from "./verify.js";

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
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import acmeAxios from "./axios.js";
import { createAlpnCertificate } from "./crypto/index.js";
import { fetchHttpChallenge } from "./http-challenge.js";
import { createChallengeFn } from "./verify.js";

declare const describe: any;
declare const it: any;
declare const before: any;
declare const after: any;
declare const beforeEach: any;

const TOKEN = "test-token";
const KEY_AUTHORIZATION = "test-token.thumbprint";
const CHALLENGE_PATH = `/.well-known/acme-challenge/${TOKEN}`;

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

describe("challenge private network policy", () => {
  const authz = { identifier: { type: "dns", value: "localhost" } };
  const challenge = { type: "http-01", token: TOKEN };

  it("默认拒绝解析到私网/回环的本地名称", async () => {
    const { challenges } = createChallengeFn({ logger: { info() {} } });
    await assert.rejects(() => challenges["http-01"](authz, challenge, KEY_AUTHORIZATION), /非公网地址/);
  });
});

describe("HTTP-01 重定向", () => {
  const originalLookup = dns.promises.lookup;
  const originalSettings = { ...(acmeAxios.defaults as any).acmeSettings };
  const servers: http.Server[] = [];
  let httpPort: number;
  let httpsPort: number;
  let otherPort: number;
  // 每个用例按需替换：源站 HTTP、源站 HTTPS（自签名证书）、另一台主机的 HTTP
  let onHttp: Handler;
  let onHttps: Handler;
  let onOtherHost: Handler;

  const respondKey: Handler = (_req, res) => res.end(`${KEY_AUTHORIZATION}\n`);
  const respondNotFound: Handler = (_req, res) => {
    res.statusCode = 404;
    res.end("not found");
  };
  const redirectTo = (statusCode: number, location: string): Handler => {
    return (_req, res) => {
      res.writeHead(statusCode, { Location: location });
      res.end();
    };
  };

  async function listen(server: http.Server, port: number, host: string) {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, resolve);
    });
    servers.push(server);
    return (server.address() as AddressInfo).port;
  }

  function verify(host = "origin.test") {
    const { challenges } = createChallengeFn({ logger: { info() {} }, allowPrivateNetworks: true });
    const authz = { identifier: { type: "dns", value: host } };
    return challenges["http-01"](authz, { type: "http-01", token: TOKEN }, KEY_AUTHORIZATION);
  }

  before(async () => {
    const [key, cert] = await createAlpnCertificate({ identifier: { value: "origin.test" } }, KEY_AUTHORIZATION);
    httpPort = await listen(http.createServer((req, res) => onHttp(req, res)), 0, "127.0.0.1");
    httpsPort = await listen(https.createServer({ key, cert }, (req, res) => onHttps(req, res)), 0, "127.0.0.1");
    // 与源站同端口但不同 IP，用于确认跳转后连接的是目标主机而不是源站
    await listen(http.createServer((req, res) => onOtherHost(req, res)), httpPort, "::1");
    otherPort = await listen(http.createServer(respondKey), 0, "127.0.0.1");

    const settings = (acmeAxios.defaults as any).acmeSettings;
    settings.httpChallengePort = httpPort;
    settings.httpsChallengePort = httpsPort;

    const hosts: Record<string, dns.LookupAddress[]> = {
      "origin.test": [{ address: "127.0.0.1", family: 4 }],
      "other.test": [{ address: "::1", family: 6 }],
      // 第一个地址返回 404，第二个地址才有验证文件
      "dual.test": [
        { address: "::1", family: 6 },
        { address: "127.0.0.1", family: 4 },
      ],
    };
    (dns.promises as any).lookup = async (hostname: string) => {
      const addresses = hosts[hostname];
      if (!addresses) {
        throw new Error(`getaddrinfo ENOTFOUND ${hostname}`);
      }
      return addresses;
    };
  });

  after(() => {
    dns.promises.lookup = originalLookup;
    (acmeAxios.defaults as any).acmeSettings = originalSettings;
    for (const server of servers) {
      server.close();
    }
  });

  beforeEach(() => {
    onHttp = respondNotFound;
    onHttps = respondNotFound;
    onOtherHost = respondNotFound;
  });

  it("直接返回 key authorization 时通过，并忽略尾部空白", async () => {
    onHttp = respondKey;
    assert.equal(await verify(), true);
  });

  for (const statusCode of [301, 302, 307, 308]) {
    it(`跟随 ${statusCode} 跳转到自签名证书的 HTTPS`, async () => {
      onHttp = redirectTo(statusCode, `https://origin.test:${httpsPort}${CHALLENGE_PATH}`);
      onHttps = respondKey;
      assert.equal(await verify(), true);
    });
  }

  it("跨主机跳转时重新解析并连接目标主机", async () => {
    let receivedHost = "";
    onHttp = redirectTo(301, `http://other.test:${httpPort}/central`);
    onOtherHost = (req, res) => {
      receivedHost = req.headers.host;
      respondKey(req, res);
    };
    assert.equal(await verify(), true);
    assert.equal(receivedHost, `other.test:${httpPort}`);
  });

  it("支持相对路径的 Location", async () => {
    onHttp = (req, res) => {
      if (req.url === "/acme/key") {
        respondKey(req, res);
        return;
      }
      redirectTo(302, "/acme/key")(req, res);
    };
    assert.equal(await verify(), true);
  });

  for (const statusCode of [300, 303, 304]) {
    it(`拒绝 ${statusCode} 状态码`, async () => {
      onHttp = redirectTo(statusCode, `https://origin.test:${httpsPort}${CHALLENGE_PATH}`);
      onHttps = respondKey;
      await assert.rejects(() => verify(), new RegExp(`状态码 ${statusCode}`));
    });
  }

  it("拒绝跳转到非授权端口", async () => {
    onHttp = redirectTo(301, `http://origin.test:${otherPort}${CHALLENGE_PATH}`);
    await assert.rejects(() => verify(), /端口/);
  });

  it("拒绝跳转到非 http/https 协议", async () => {
    onHttp = redirectTo(301, "ftp://origin.test/key");
    await assert.rejects(() => verify(), /协议/);
  });

  it("最多跟随 10 次跳转", async () => {
    let remaining = 10;
    onHttp = (req, res) => {
      if (remaining === 0) {
        respondKey(req, res);
        return;
      }
      remaining--;
      redirectTo(302, `/hop-${remaining}`)(req, res);
    };
    assert.equal(await verify(), true);
    remaining = 11;
    await assert.rejects(() => verify(), /超过 10 次/);
  });

  it("仅 HTTPS 可访问而 HTTP 不可访问时不通过", async () => {
    onHttps = respondKey;
    await assert.rejects(() => verify(), /404/);
  });

  it("跳转目标解析到不允许的地址时拒绝且不发起请求", async () => {
    let requested = false;
    onHttp = redirectTo(301, `http://other.test:${httpPort}/internal`);
    onOtherHost = (req, res) => {
      requested = true;
      respondKey(req, res);
    };
    const promise = fetchHttpChallenge({
      hostname: "origin.test",
      path: CHALLENGE_PATH,
      expected: KEY_AUTHORIZATION,
      httpPort,
      httpsPort,
      isAllowedAddress: address => address === "127.0.0.1",
    });
    await assert.rejects(promise, /非公网地址/);
    assert.equal(requested, false);
  });

  it("前一个解析地址校验失败时尝试下一个地址", async () => {
    onHttp = respondKey;
    assert.equal(await verify("dual.test"), true);
  });
});
