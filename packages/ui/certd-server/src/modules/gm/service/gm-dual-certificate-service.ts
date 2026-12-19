import crypto from "node:crypto";
import { createSm2Csr, generateSm2PrivateKey, getSm2PublicKeyPem, signSm2Csr, LocalSm2KmcProvider, GmKmcEnvelope, GmKmcProvider } from "@certd/plugin-lib";
import { GmCertificatePairEntity } from "../entity/gm-certificate-pair.js";

export type GmCertificateRole = "signature" | "encryption";

export type GmIssueDualCertificateReq = {
  userId: number;
  projectId?: number;
  caId?: number;
  caCertPem: string;
  caPrivateKeyPem: string;
  domains: string[];
  validityDays?: number;
  kmc?: GmKmcProvider;
};

export type GmDualCertificateResult = {
  pairId: string;
  status: "active";
  domains: string[];
  signature: {
    role: "signature";
    certPem: string;
    fullchainPem: string;
    serialNumber: string;
    privateKeyPem: string;
  };
  encryption: {
    role: "encryption";
    certPem: string;
    fullchainPem: string;
    serialNumber: string;
    kmcId: string;
  };
  envelope: GmKmcEnvelope;
};

export class GmDualCertificateService {
  repository?: any;

  constructor(opts?: { repository?: any }) {
    this.repository = opts?.repository;
  }

  async issueDual(req: GmIssueDualCertificateReq): Promise<GmDualCertificateResult> {
    const domains = (req.domains || []).map(item => String(item).trim().toLowerCase()).filter(Boolean);
    if (domains.length === 0) {
      throw new Error("双证书签发域名不能为空");
    }
    const commonName = domains[0];
    const validityDays = req.validityDays || 365;
    const caCert = new crypto.X509Certificate(req.caCertPem);
    const caLimit = new Date(caCert.validTo).getTime() - 7 * 24 * 3600 * 1000;
    const notBefore = Date.now() - 5 * 60 * 1000;
    const notAfter = Math.min(Date.now() + validityDays * 24 * 3600 * 1000, caLimit);
    if (notAfter <= notBefore) {
      throw new Error("CA证书剩余有效期不足，无法签发双证书");
    }

    const signaturePrivateKeyPem = await generateSm2PrivateKey();
    const signatureCsr = await createSm2Csr({ domains, commonName, privateKeyPem: signaturePrivateKeyPem });
    const signatureCert = await signSm2Csr({
      caCertPem: req.caCertPem,
      caPrivateKeyPem: req.caPrivateKeyPem,
      csrPem: signatureCsr.csrPem,
      serialNumber: crypto.randomBytes(16).toString("hex").toUpperCase(),
      notBefore,
      notAfter,
      subjectCn: commonName,
      domains,
      usage: "server",
      keyUsage: "digitalSignature",
    });

    const kmc = req.kmc || new LocalSm2KmcProvider();
    const encryptionKey = await kmc.generateEncryptionKey({ domains, commonName });
    const encryptionCert = await signSm2Csr({
      caCertPem: req.caCertPem,
      caPrivateKeyPem: req.caPrivateKeyPem,
      csrPem: encryptionKey.csrPem,
      serialNumber: crypto.randomBytes(16).toString("hex").toUpperCase(),
      notBefore,
      notAfter,
      subjectCn: commonName,
      domains,
      usage: "server",
      keyUsage: "keyEncipherment,dataEncipherment,keyAgreement",
    });
    const signaturePublicKeyPem = await getSm2PublicKeyPem(signaturePrivateKeyPem);
    const envelope = await kmc.createEnvelope({
      privateKeyPem: encryptionKey.privateKeyPem,
      recipientPublicKeyPem: signaturePublicKeyPem,
    });

    const pairId = crypto.randomUUID().replace(/-/g, "");
    const now = Date.now();
    const entity = Object.assign(new GmCertificatePairEntity(), {
      id: pairId,
      userId: req.userId,
      projectId: req.projectId ?? null,
      caId: req.caId ?? null,
      domains: JSON.stringify(domains),
      status: "active",
      signatureSerial: signatureCert.serialNumber,
      encryptionSerial: encryptionCert.serialNumber,
      signatureCertPem: `${signatureCert.certPem.trim()}\n${req.caCertPem.trim()}\n`,
      encryptionCertPem: `${encryptionCert.certPem.trim()}\n${req.caCertPem.trim()}\n`,
      kmcId: encryptionKey.kmcId,
      createTime: now,
      updateTime: now,
    });
    if (this.repository) {
      await this.repository.save(entity);
    }
    return {
      pairId,
      status: "active",
      domains,
      signature: {
        role: "signature",
        certPem: signatureCert.certPem,
        fullchainPem: entity.signatureCertPem,
        serialNumber: signatureCert.serialNumber,
        privateKeyPem: signaturePrivateKeyPem,
      },
      encryption: {
        role: "encryption",
        certPem: encryptionCert.certPem,
        fullchainPem: entity.encryptionCertPem,
        serialNumber: encryptionCert.serialNumber,
        kmcId: encryptionKey.kmcId,
      },
      envelope,
    };
  }
}
