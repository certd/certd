import assert from "node:assert/strict";
import crypto from "node:crypto";
import { LocalSm2KmcProvider, getSm2PublicKeyPem, generateSm2PrivateKey } from "@certd/plugin-lib";
import { createRootCa, getX509Summary } from "../../local-ca/service/local-ca-crypto.js";
import { GmDualCertificateService } from "./gm-dual-certificate-service.js";

describe("GM 双证书与本地KMC", function (this: any) {
  this.timeout(30000);

  it("本地KMC生成加密密钥并支持SM2信封封装/解封", async () => {
    const kmc = new LocalSm2KmcProvider();
    const recipientPrivateKey = await generateSm2PrivateKey();
    const recipientPublicKey = await getSm2PublicKeyPem(recipientPrivateKey);
    const generated = await kmc.generateEncryptionKey({ domains: ["kmc.example.com"] });
    assert.match(generated.csrPem, /BEGIN CERTIFICATE REQUEST/);
    const envelope = await kmc.createEnvelope({ privateKeyPem: generated.privateKeyPem, recipientPublicKeyPem: recipientPublicKey });
    assert.equal(envelope.format, "certd-sm2-envelope-v1");
    const opened = await kmc.openEnvelope({ privateKeyPem: recipientPrivateKey, envelope });
    assert.equal(opened, generated.privateKeyPem);
  });

  it("SM2 CA 签发签名证书与加密证书并生成配对记录", async () => {
    const root = await createRootCa({ subject: { CN: "GM Dual Root" }, keyType: "sm2", validityYears: 2 });
    const saved: any[] = [];
    const service = new GmDualCertificateService({ repository: { async save(entity: any) { saved.push(entity); } } });
    const result = await service.issueDual({
      userId: 1,
      caId: 1,
      caCertPem: root.certPem,
      caPrivateKeyPem: root.privateKeyPem,
      domains: ["dual.sm2.example.com", "www.dual.sm2.example.com"],
      validityDays: 30,
    });
    assert.equal(result.status, "active");
    assert.equal(result.signature.role, "signature");
    assert.equal(result.encryption.role, "encryption");
    assert.equal(saved.length, 1);
    assert.equal(saved[0].id, result.pairId);

    const rootCert = new crypto.X509Certificate(root.certPem);
    const sigCert = new crypto.X509Certificate(result.signature.certPem);
    const encCert = new crypto.X509Certificate(result.encryption.certPem);
    assert.equal(sigCert.verify(rootCert.publicKey), true);
    assert.equal(encCert.verify(rootCert.publicKey), true);
    assert.match(sigCert.subjectAltName || "", /dual\.sm2\.example\.com/);
    assert.match(encCert.subjectAltName || "", /www\.dual\.sm2\.example\.com/);
    assert.ok(getX509Summary(result.signature.certPem).keyUsage.includes("digitalSignature"));
    assert.ok(getX509Summary(result.encryption.certPem).keyUsage.includes("keyEncipherment"));
    assert.ok(getX509Summary(result.encryption.certPem).keyUsage.includes("keyAgreement"));

    const kmc = new LocalSm2KmcProvider();
    const opened = await kmc.openEnvelope({ privateKeyPem: result.signature.privateKeyPem, envelope: result.envelope });
    assert.equal(encCert.checkPrivateKey(crypto.createPrivateKey(opened)), true);
  });
});
