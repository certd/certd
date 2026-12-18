import assert from "node:assert/strict";
import { generateQiniuV2Auth, QiniuClient } from "./sdk.js";

describe("Qiniu V2 auth", () => {
  it("signs api.qiniu.com request with Qiniu V2", () => {
    const auth = generateQiniuV2Auth({
      accessKey: "ak",
      secretKey: "sk",
      method: "PUT",
      url: "https://api.qiniu.com/domain/example.com/httpsconf",
      body: {
        certId: "cert-id",
        forceHttps: false,
        http2Enable: true,
      },
      date: "20260213T120000Z",
    });

    assert.equal(auth.authorization, "Qiniu ak:Oibem60K4tOT4I8WOR-HJIec_P8=");
    assert.equal(auth.xQiniuDate, "20260213T120000Z");
    assert.equal(auth.body, '{"certId":"cert-id","forceHttps":false,"http2Enable":true}');
  });

  it("sends V2 headers and compact JSON body", async () => {
    const calls: any[] = [];
    const client = new QiniuClient({
      http: {
        async request(config: any) {
          calls.push(config);
          return { code: 200 };
        },
      } as any,
      access: { accessKey: "ak", secretKey: "sk" } as any,
      logger: { info() {}, warn() {}, error() {} } as any,
    });

    await client.doRequestV2("https://api.qiniu.com/domain/example.com/httpsconf", "put", {
      certId: "cert-id",
      forceHttps: false,
      http2Enable: true,
    });

    assert.equal(calls.length, 1);
    const req = calls[0];
    assert.equal(req.method, "put");
    assert.equal(req.url, "https://api.qiniu.com/domain/example.com/httpsconf");
    assert.equal(req.headers["Content-Type"], "application/json");
    assert.match(req.headers["X-Qiniu-Date"], /^\d{8}T\d{6}Z$/);
    assert.match(req.headers.Authorization, /^Qiniu ak:/);
    assert.equal(req.data, '{"certId":"cert-id","forceHttps":false,"http2Enable":true}');
  });
});
