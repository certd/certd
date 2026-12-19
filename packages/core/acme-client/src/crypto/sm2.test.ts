// @ts-nocheck
import assert from "node:assert/strict";
import crypto from "node:crypto";
import HttpClient from "../http.js";
import { createSm2Jwk, createSm2PrivateKey, derToRawSm2Signature, getSm2PublicKeyPem, normalizeSm2JwsSignature, signSm2Jws, verifySm2Jws } from "./sm2.js";
import { createAlpnCertificate, createCsr, isAlpnCertificateAuthorizationValid, readCsrDomains } from "./index.js";
import * as x509 from "@peculiar/x509";

describe("acme-client SM2 JWS", () => {
  let privateKeyPem: string;
  let publicKeyPem: string;
  before(() => {
    privateKeyPem = createSm2PrivateKey().toString();
    publicKeyPem = getSm2PublicKeyPem(privateKeyPem);
  });

  it("raw r/s 含前导零时生成规范 DER", () => {
    const raw = Buffer.alloc(64);
    raw[31] = 1;
    raw[63] = 1;
    const der = normalizeSm2JwsSignature(raw);
    assert.equal(der.toString("hex"), "3006020101020101");
  });

  it("raw 签名首字节为 0x30 时仍按 r||s 解析", () => {
    const raw = Buffer.alloc(64, 0x11);
    raw[0] = 0x30;
    const der = normalizeSm2JwsSignature(raw);
    assert.equal(der[0], 0x30);
    assert.ok(der.length > 64);
    assert.deepEqual(derToRawSm2Signature(der), raw);
  });

  it("SM2 JWK 与签名验签", () => {
    const jwk = createSm2Jwk(privateKeyPem);
    assert.equal(jwk.kty, "EC");
    assert.equal(jwk.crv, "sm2p256v1");
    assert.equal(Buffer.from(jwk.x, "base64url").length, 32);
    const data = Buffer.from("acme-sm2-jws");
    const signature = signSm2Jws(privateKeyPem, data);
    assert.equal(signature.length, 64);
    assert.equal(verifySm2Jws(publicKeyPem, data, signature), true);
    assert.equal(verifySm2Jws(publicKeyPem, data, signature, "different-user-id"), false);
    assert.equal(verifySm2Jws(publicKeyPem, data, Buffer.from("bad")), false);
  });

  it("HttpClient 为 SM2 账户密钥生成 SM2-with-SM3 JWS", () => {
    const client = new HttpClient("https://ca.example.com/directory", Buffer.from(privateKeyPem));
    const body = client.createSignedBody("https://ca.example.com/order", { identifiers: [] }, { nonce: "nonce-1" });
    const header = JSON.parse(Buffer.from(body.protected, "base64url").toString("utf8"));
    assert.equal(header.alg, "SM2-with-SM3");
    assert.equal(header.jwk.crv, "sm2p256v1");
    const signingInput = Buffer.from(`${body.protected}.${body.payload}`);
    assert.equal(Buffer.from(body.signature, "base64url").length, 64);
    assert.equal(verifySm2Jws(publicKeyPem, signingInput, Buffer.from(body.signature, "base64url")), true);
  });

  it("SM2 TLS-ALPN-01 生成带 acmeIdentifier 的自签证书", async () => {
    const keyAuthorization = "token.thumbprint";
    const [, certPem] = await createAlpnCertificate({ identifier: { value: "alpn.example.com" } }, keyAuthorization, privateKeyPem);
    assert.equal(isAlpnCertificateAuthorizationValid(certPem.toString(), keyAuthorization), true);
    const cert = new crypto.X509Certificate(certPem);
    assert.match(cert.subjectAltName || "", /alpn\.example\.com/);
    assert.equal(cert.verify(cert.publicKey), true);
    const parsed = new x509.X509Certificate(certPem.toString());
    const alpnExt = parsed.extensions.find(ext => ext.type === "1.3.6.1.5.5.7.1.31");
    assert.equal(alpnExt?.critical, true);
    const kuExt = parsed.extensions.find(ext => ext.type === "2.5.29.15");
    assert.equal(kuExt?.critical, true);
    assert.match(parsed.signatureAlgorithm?.name || "", /1\.2\.156\.10197\.1\.501|SM2/i);
    const validityMs = parsed.notAfter.getTime() - parsed.notBefore.getTime();
    assert.ok(validityMs > 0 && validityMs <= 2 * 24 * 60 * 60 * 1000);
  });

  it("通用 createCsr 支持 SM2 私钥", async () => {
    const [key, csr] = await createCsr({ commonName: "sm2.example.com", altNames: ["sm2.example.com", "www.sm2.example.com"] }, privateKeyPem);
    assert.equal(key.toString(), privateKeyPem);
    const domains = readCsrDomains(csr.toString());
    assert.equal(domains.commonName, "sm2.example.com");
    assert.ok(domains.altNames.includes("www.sm2.example.com"));
  });
});
