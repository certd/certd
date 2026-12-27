import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
// @ts-ignore
import forge from "node-forge";
import { buildP7bCertificateBundle } from "../src/cert/p7b.js";

type TestCertificate = {
  cert: any;
  key: any;
  pem: string;
};

function createTestCertificate(opts: {
  commonName: string;
  serialNumber: string;
  isCa: boolean;
  issuer?: TestCertificate;
}): TestCertificate {
  const keys = forge.pki.rsa.generateKeyPair(1024);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = opts.serialNumber;
  cert.validFrom = "2025-01-01T00:00:00Z";
  cert.validTo = "2035-01-01T00:00:00Z";
  cert.setSubject([{ name: "commonName", value: opts.commonName }]);
  cert.setIssuer(opts.issuer ? opts.issuer.cert.subject.attributes : cert.subject.attributes);
  if (opts.isCa) {
    cert.setExtensions([
      { name: "basicConstraints", cA: true },
      { name: "keyUsage", keyCertSign: true, cRLSign: true },
    ]);
  } else {
    cert.setExtensions([
      { name: "basicConstraints", cA: false },
      { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
    ]);
  }
  cert.sign(opts.issuer ? opts.issuer.key : keys.privateKey, forge.md.sha256.create());
  return {
    cert,
    key: keys.privateKey,
    pem: forge.pki.certificateToPem(cert),
  };
}

function parseCertificates(pem: string): X509Certificate[] {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  return blocks.map(item => new X509Certificate(item));
}

const root = createTestCertificate({ commonName: "Test Root CA", serialNumber: "01", isCa: true });
const intermediate = createTestCertificate({ commonName: "Test Intermediate CA", serialNumber: "02", isCa: true, issuer: root });
const leaf = createTestCertificate({ commonName: "example.com", serialNumber: "03", isCa: false, issuer: intermediate });
const chainPem = `${leaf.pem.trim()}\n${intermediate.pem.trim()}\n`;

describe("buildP7bCertificateBundle", () => {
  it("appends the trusted self-signed root certificate when ACME fullchain omits it", () => {
    const result = buildP7bCertificateBundle(chainPem, [root.pem]);
    const certificates = parseCertificates(result);

    assert.equal(certificates.length, 3);
    assert.equal(certificates[0].fingerprint256, new X509Certificate(leaf.pem).fingerprint256);
    assert.equal(certificates[1].fingerprint256, new X509Certificate(intermediate.pem).fingerprint256);
    assert.equal(certificates[2].fingerprint256, new X509Certificate(root.pem).fingerprint256);
    assert.equal(certificates[2].verify(certificates[2].publicKey), true);
  });

  it("leaves the chain unchanged when no matching trusted root is available", () => {
    const result = buildP7bCertificateBundle(chainPem, []);
    const certificates = parseCertificates(result);

    assert.equal(certificates.length, 2);
    assert.equal(certificates[1].fingerprint256, new X509Certificate(intermediate.pem).fingerprint256);
  });

  it("does not append a duplicate root to an already complete chain", () => {
    const completeChain = `${chainPem}${root.pem.trim()}\n`;
    const result = buildP7bCertificateBundle(completeChain, [root.pem]);
    const certificates = parseCertificates(result);

    assert.equal(certificates.length, 3);
    assert.equal(certificates[2].fingerprint256, new X509Certificate(root.pem).fingerprint256);
  });
});
