import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { AcmeServerService } from "./acme-server-service.js";

describe("ACME HTTP-01 真实 HTTP 请求", function (this: any) {
  this.timeout(30000);

  it("正确响应通过，错误 token 与错误内容失败", async function (this: any) {
    const publicIp = "203.0.114.2";
    const host = "http-acme-test.example";
    const hostsPath = "/etc/hosts";
    const originalHosts = fs.readFileSync(hostsPath, "utf8");
    let ipAdded = false;
    let server: http.Server | null = null;
    let expectedBody = "";
    try {
      fs.writeFileSync(hostsPath, `${originalHosts}\n${publicIp} ${host}\n`);
      execFileSync("ip", ["addr", "add", `${publicIp}/32`, "dev", "lo"]);
      ipAdded = true;
      server = http.createServer((req, res) => {
        if (req.url === "/.well-known/acme-challenge/token-1") {
          res.writeHead(200);
          res.end(expectedBody);
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(80, publicIp, resolve);
      });
      const service: any = new AcmeServerService();
      const challenge = { type: "http-01", token: "token-1", keyAuthorization: "token-1.thumbprint" };
      const authz = { identifierValue: host };
      expectedBody = challenge.keyAuthorization;
      await service.performValidation(challenge, authz, undefined);
      expectedBody = "wrong-body";
      await assert.rejects(() => service.performValidation(challenge, authz, undefined), /HTTP-01校验内容不匹配/);
      expectedBody = challenge.keyAuthorization;
      await assert.rejects(() => service.performValidation({ ...challenge, token: "missing-token" }, authz, undefined), /HTTP-01校验失败/);
    } catch (e: any) {
      if (e?.code === "EADDRINUSE") {
        this.skip();
      }
      throw e;
    } finally {
      if (server) {
        await new Promise<void>(resolve => server!.close(() => resolve()));
      }
      if (ipAdded) {
        execFileSync("ip", ["addr", "del", `${publicIp}/32`, "dev", "lo"]);
      }
      fs.writeFileSync(hostsPath, originalHosts);
    }
  });
});
