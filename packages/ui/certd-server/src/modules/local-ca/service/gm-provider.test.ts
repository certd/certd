import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  buildSm2Auth01Message,
  createSm2Auth01Signature,
  CertReader,
  createSm2Csr,
  createSm2Jwk,
  generateSm2PrivateKey,
  getGmCapabilities,
  getSm2JwkThumbprint,
  signSm2Data,
  verifySm2Data,
} from "@certd/plugin-lib";
import { getCsrDomains } from "../../cert/service/cert-utils.js";
import { getX509Summary, issueLeafCertificate, createRootCa } from "./local-ca-crypto.js";

describe("GM OpenSSL provider ACME primitives", () => {
  async function createKeys() {
    const privateKeyPem = await generateSm2PrivateKey();
    const publicKeyPem = crypto.createPublicKey(privateKeyPem).export({ type: "spki", format: "pem" }).toString();
    return { privateKeyPem, publicKeyPem };
  }

  it("SM2 CSR 可被 ACME 域名解析逻辑读取", async () => {
    const { csrPem } = await createSm2Csr({ domains: ["sm2.example.com", "www.sm2.example.com"], commonName: "sm2.example.com" });
    const domains = getCsrDomains(csrPem).map(item => item.toLowerCase()).sort();
    assert.deepEqual(domains, ["sm2.example.com", "www.sm2.example.com"]);
  });

  it("SM2 证书详情可被查看且不报错", async () => {
    const root = await createRootCa({ subject: { CN: "SM2 Detail Root" }, keyType: "sm2", validityYears: 2 });
    const issued = await issueLeafCertificate({
      caCertPem: root.certPem,
      caPrivateKeyPem: root.privateKeyPem,
      domains: ["detail.sm2.example.com"],
      keyType: "sm2",
      validityDays: 30,
    });
    const parsed = CertReader.readCertDetail(issued.crt);
    assert.equal(parsed.detail.domains.commonName, "detail.sm2.example.com");
    assert.ok((parsed.detail as any).fingerprints?.fingerprint256);
    const summary = getX509Summary(issued.crt);
    assert.match(summary.signatureAlgorithm, /SM2/i);
    assert.ok(summary.keyUsage.includes("digitalSignature"));
    assert.equal(summary.ca, false);
  });

  it("检测 OpenSSL 的 SM2/SM3/SM4 能力", async () => {
    const capabilities = await getGmCapabilities();
    assert.equal(capabilities.sm2, true);
    assert.equal(capabilities.sm3, true);
    assert.equal(capabilities.sm4, true);
    assert.match(capabilities.opensslVersion, /OpenSSL/i);
  });

  it("生成 sm2p256v1 JWK 与 RFC7638 thumbprint", async () => {
    const { privateKeyPem } = await createKeys();
    const jwk = createSm2Jwk(privateKeyPem);
    assert.equal(jwk.kty, "EC");
    assert.equal(jwk.crv, "sm2p256v1");
    assert.equal(Buffer.from(jwk.x, "base64url").length, 32);
    assert.equal(Buffer.from(jwk.y, "base64url").length, 32);
    const canonical = JSON.stringify({ crv: "sm2p256v1", kty: "EC", x: jwk.x, y: jwk.y });
    assert.equal(getSm2JwkThumbprint(jwk), crypto.createHash("sha256").update(canonical).digest("base64url"));
  });

  it("SM2 签名可被 OpenSSL 验签，且篡改数据验签失败", async () => {
    const { privateKeyPem, publicKeyPem } = await createKeys();
    const signature = await signSm2Data({ privateKeyPem, data: "certd-sm2-acme" });
    assert.equal(await verifySm2Data({ publicKeyPem, data: "certd-sm2-acme", signature }), true);
    assert.equal(await verifySm2Data({ publicKeyPem, data: "certd-sm2-acme-tampered", signature }), false);
  });

  it("按草案构造 auth-01 签名输入并生成可验证签名", async () => {
    const { privateKeyPem, publicKeyPem } = await createKeys();
    const jwk = createSm2Jwk(privateKeyPem);
    const accountThumbprint = getSm2JwkThumbprint(jwk);
    const opts = {
      challengeUrl: "https://ca.example.com/acme/chall/1",
      token: "token-123",
      accountThumbprint,
    };
    const message = buildSm2Auth01Message(opts);
    assert.equal(message.toString("utf8"), `ACME auth-01\u0000${opts.challengeUrl}\u0000${opts.token}\u0000${accountThumbprint}`);
    const signature = await createSm2Auth01Signature({ ...opts, privateKeyPem });
    const signatureDer = Buffer.from(signature, "base64url");
    assert.equal(await verifySm2Data({ publicKeyPem, data: message, signature: signatureDer }), true);
    assert.equal(await verifySm2Data({ publicKeyPem, data: message, signature: Buffer.from(signatureDer).reverse() }), false);
  });
});
