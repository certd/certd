import assert from "node:assert/strict";
import fs from "node:fs";
import { CertConverter } from "../src/cert/convert.js";

describe("CertConverter.convertP7b", () => {
  it("requests binary DER output and stores it as base64", async () => {
    const converter = new CertConverter({ logger: { info() {}, warn() {}, error() {} } as any });
    const p7bDer = Buffer.from("MCMGCSqGSIb3DQEHAqAWMBQCAQExADALBgkqhkiG9wBBwExAA==", "base64");

    converter.exec = async (cmd, args) => {
      assert.equal(cmd, "openssl");
      assert.deepEqual(args.slice(0, 6), ["crl2pkcs7", "-nocrl", "-certfile", "/tmp/test.crt", "-outform", "DER"]);
      assert.equal(args[6], "-out");
      fs.writeFileSync(args[7], p7bDer);
    };

    const result = await converter.convertP7b({ tmpCrtPath: "/tmp/test.crt" } as any);

    assert.equal(result, p7bDer.toString("base64"));
    assert.equal(result.startsWith("-----BEGIN PKCS7-----"), false);
  });
});
