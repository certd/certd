import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CertConverter } from "../src/cert/convert.js";

describe("CertConverter.convertP7b", () => {
  it("feeds a dedicated bundle file to OpenSSL and stores binary DER as base64", async () => {
    const converter = new CertConverter({ logger: { info() {}, warn() {}, error() {} } as any });
    const p7bDer = Buffer.from("MCMGCSqGSIb3DQEHAqAWMBQCAQExADALBgkqhkiG9wBBwExAA==", "base64");
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "certd-convert-p7b-"));
    const tmpCrtPath = path.join(tempDir, "fullchain.pem");
    fs.writeFileSync(tmpCrtPath, "test chain without PEM blocks");
    let bundlePath = "";

    converter.exec = async (cmd, args) => {
      assert.equal(cmd, "openssl");
      assert.deepEqual(args.slice(0, 6), ["crl2pkcs7", "-nocrl", "-certfile", args[3], "-outform", "DER"]);
      assert.notEqual(args[3], tmpCrtPath);
      bundlePath = args[3];
      assert.equal(fs.readFileSync(bundlePath, "utf8"), "test chain without PEM blocks");
      assert.equal(args[6], "-out");
      fs.writeFileSync(args[7], p7bDer);
    };

    try {
      const result = await converter.convertP7b({ tmpCrtPath } as any);

      assert.equal(result, p7bDer.toString("base64"));
      assert.equal(result.startsWith("-----BEGIN PKCS7-----"), false);
      assert.equal(fs.existsSync(bundlePath), false);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
