import assert from "node:assert/strict";
import { NextTerminalRefreshCert } from "./plugin-refresh-cert.js";

describe("NextTerminalRefreshCert", () => {
  it("远程证书选项过滤不可编辑的 self-signed 证书", async () => {
    const plugin = new NextTerminalRefreshCert();
    plugin.accessId = "access-1";
    plugin.logger = { info() {}, error() {} } as any;
    plugin.ctx = {
      accessService: {
        async getById() {
          return {
            ctx: {},
            async GetCertificateList() {
              return {
                list: [
                  { id: "self-1", commonName: "nt.local", type: "self-signed" },
                  { id: "imported-1", commonName: "example.com", type: "imported" },
                  { id: "issued-1", commonName: "issued.example.com", type: "issued" },
                ],
              };
            },
          };
        },
      },
    } as any;
    const options = await plugin.onGetCertList({});
    assert.deepEqual(options, [
      { value: "imported-1", label: "example.com <imported-1>", domain: "example.com" },
      { value: "issued-1", label: "issued.example.com <issued-1>", domain: "issued.example.com" },
    ]);
  });
});
