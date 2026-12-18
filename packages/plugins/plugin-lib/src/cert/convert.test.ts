import assert from "node:assert/strict";
import { CertConverter } from "./convert.js";

describe("CertConverter", () => {
  it("rejects unsupported PFX options before reading the certificate", async () => {
    const converter = new CertConverter({ logger: { info() {}, warn() {}, error() {} } as any });

    await assert.rejects(converter.convert({ cert: {} as any, pfxPassword: "", pfxArgs: "; echo injected" }), /不支持的PFX转换参数/);
  });
});

describe("CertReader/CertConverter SM2", () => {
  const logger = { info() {}, warn() {}, error() {} };
  async function createSm2Cert() {
    const { createSm2RootCa, createSm2Csr, signSm2Csr } = await import("./gm/index.js");
    const root = await createSm2RootCa({
      subject: { CN: "SM2 Test Root" },
      serialNumber: "01",
      notBefore: Date.now() - 60_000,
      notAfter: Date.now() + 365 * 86400_000,
      pathLength: 1,
    });
    const csr = await createSm2Csr({ domains: ["sm2.example.com"], commonName: "sm2.example.com" });
    const leaf = await signSm2Csr({
      caCertPem: root.certPem,
      caPrivateKeyPem: root.privateKeyPem,
      csrPem: csr.csrPem,
      serialNumber: "1001",
      notBefore: Date.now() - 60_000,
      notAfter: Date.now() + 30 * 86400_000,
      subjectCn: "sm2.example.com",
      domains: ["sm2.example.com"],
      usage: "server",
    });
    return { crt: `${leaf.certPem.trim()}\n${root.certPem.trim()}\n`, key: csr.privateKeyPem };
  }

  it("CertReader 可解析 SM2 证书", async () => {
    const { CertReader } = await import("./cert-reader.js");
    const { crt, key } = await createSm2Cert();
    const reader = new CertReader({ crt, key });
    assert.deepEqual(reader.getAllDomains(), ["sm2.example.com"]);
    assert.ok(reader.expires > Date.now());
    assert.equal(reader.detail.issuer.commonName, "SM2 Test Root");
  });

  it("CertConverter 可生成 SM2 的 PFX/DER/P7B，并跳过 JKS", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { spawnSync } = await import("node:child_process");
    const { CertConverter } = await import("./convert.js");
    const { crt, key } = await createSm2Cert();
    const converter = new CertConverter({ logger: logger as any });
    const res = await converter.convert({ cert: { crt, key }, pfxPassword: "test123", pfxArgs: "" });
    assert.ok(res.pfx);
    assert.ok(res.der);
    assert.ok(res.p7b);
    assert.equal(res.jks, "");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "certd-sm2-conv-"));
    try {
      const pfxPath = path.join(dir, "sm2.pfx");
      fs.writeFileSync(pfxPath, Buffer.from(res.pfx, "base64"));
      const check = spawnSync("openssl", ["pkcs12", "-in", pfxPath, "-passin", "pass:test123", "-nodes", "-info"], { encoding: "utf8" });
      assert.equal(check.status, 0, check.stderr);
      assert.match(check.stderr + check.stdout, /SM2|sm2/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CertConverter 支持 SM4 加密 PFX", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { spawnSync } = await import("node:child_process");
    const { CertConverter } = await import("./convert.js");
    const { crt, key } = await createSm2Cert();
    const converter = new CertConverter({ logger: logger as any });
    const res = await converter.convert({ cert: { crt, key }, pfxPassword: "test123", pfxArgs: "-keypbe SM4-CBC -certpbe SM4-CBC" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "certd-sm4-conv-"));
    try {
      const pfxPath = path.join(dir, "sm4.pfx");
      fs.writeFileSync(pfxPath, Buffer.from(res.pfx, "base64"));
      const check = spawnSync("openssl", ["pkcs12", "-in", pfxPath, "-passin", "pass:test123", "-nodes", "-info"], { encoding: "utf8" });
      assert.equal(check.status, 0, check.stderr);
      assert.match(check.stderr + check.stdout, /SM4-CBC/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("直接转换 SM2 JKS 时明确报错", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { CertConverter } = await import("./convert.js");
    const { crt, key } = await createSm2Cert();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "certd-sm2-jks-"));
    try {
      const keyPath = path.join(dir, "key.pem");
      const crtPath = path.join(dir, "cert.pem");
      fs.writeFileSync(keyPath, key);
      fs.writeFileSync(crtPath, crt);
      const converter = new CertConverter({ logger: logger as any });
      await assert.rejects(converter.convertJks({ tmpKeyPath: keyPath, tmpOnePath: crtPath } as any, "test123"), /jks-go不支持SM2证书转换/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
