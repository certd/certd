import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import { rootCertificates } from "node:tls";

const PEM_CERTIFICATE_PATTERN = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
const PKCS7_PEM_PATTERN = /-----BEGIN PKCS7-----([\s\S]*?)-----END PKCS7-----/;

function extractCertificatePems(pem: string): string[] {
  return pem.match(PEM_CERTIFICATE_PATTERN)?.map(cert => cert.trim()) ?? [];
}

function isSelfSignedCertificate(cert: X509Certificate): boolean {
  try {
    return cert.ca && cert.checkIssued(cert) && cert.verify(cert.publicKey);
  } catch (e) {
    return false;
  }
}

function loadRootsFromFile(filePath?: string): string[] {
  if (!filePath) {
    return [];
  }
  try {
    return extractCertificatePems(fs.readFileSync(filePath, "utf8"));
  } catch (e) {
    return [];
  }
}

function getTrustedRoots(): string[] {
  const extraRootFiles = [process.env.NODE_EXTRA_CA_CERTS, process.env.SSL_CERT_FILE].filter(Boolean) as string[];
  return [...rootCertificates, ...extraRootFiles.flatMap(loadRootsFromFile)];
}

/**
 * Windows 导出的 P7B 通常包含完整证书路径，而 ACME 下发的 fullchain 往往不含自签名根证书。
 * 从可信根证书中匹配并补全链尾签发者，生成可供企业 VPN 等客户端导入的完整证书集合。
 */
export function buildP7bCertificateBundle(chainPem: string, trustedRoots: readonly string[] = getTrustedRoots()): string {
  const chainPems = extractCertificatePems(chainPem);
  if (chainPems.length === 0) {
    return chainPem;
  }

  let chainCerts: X509Certificate[];
  try {
    chainCerts = chainPems.map(cert => new X509Certificate(cert));
  } catch (e) {
    return chainPems.join("\n") + "\n";
  }

  const chainEnd = chainCerts[chainCerts.length - 1];
  if (isSelfSignedCertificate(chainEnd)) {
    return chainPems.join("\n") + "\n";
  }

  const existingFingerprints = new Set(chainCerts.map(cert => cert.fingerprint256));
  for (const rootPem of trustedRoots) {
    try {
      const rootCert = new X509Certificate(rootPem);
      if (!rootCert.ca || existingFingerprints.has(rootCert.fingerprint256) || !isSelfSignedCertificate(rootCert)) {
        continue;
      }
      if (chainEnd.checkIssued(rootCert) && chainEnd.verify(rootCert.publicKey)) {
        return [...chainPems, rootCert.toString().trim()].join("\n") + "\n";
      }
    } catch (e) {
      continue;
    }
  }

  return chainPems.join("\n") + "\n";
}

export function decodeP7b(p7b: string): Buffer {
  const value = p7b.trim();
  const pemMatch = value.match(PKCS7_PEM_PATTERN);
  if (pemMatch) {
    return Buffer.from(pemMatch[1].replace(/\s+/g, ""), "base64");
  }
  return Buffer.from(value, "base64");
}
