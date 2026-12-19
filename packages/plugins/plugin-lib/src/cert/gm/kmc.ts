import { createSm2Csr } from "./openssl-provider.js";
import { generateSm2PrivateKey, getSm2PublicKeyPem, sm2Decrypt, sm2Encrypt } from "./openssl-provider.js";

export type GmKmcKeyResult = {
  kmcId: string;
  privateKeyPem: string;
  publicKeyPem: string;
  csrPem: string;
};

export type GmKmcEnvelope = {
  format: "certd-sm2-envelope-v1";
  kmcId: string;
  encryptedPrivateKey: string;
};

export interface GmKmcProvider {
  generateEncryptionKey(opts: { domains: string[]; commonName?: string }): Promise<GmKmcKeyResult>;
  createEnvelope(opts: { privateKeyPem: string; recipientPublicKeyPem: string }): Promise<GmKmcEnvelope>;
  openEnvelope(opts: { privateKeyPem: string; envelope: GmKmcEnvelope | string }): Promise<string>;
}

let configuredKmcProvider: GmKmcProvider | undefined;

/** 注入生产 KMC/CMS Provider；未配置时默认使用本地测试 Provider。 */
export function setGmKmcProvider(provider: GmKmcProvider | undefined) {
  configuredKmcProvider = provider;
}

export function getGmKmcProvider(): GmKmcProvider {
  return configuredKmcProvider || new LocalSm2KmcProvider();
}

/**
 * 本地 SM2 KMC 适配器。
 * 仅用于单机/本地 CA 的双证书流程验证；生产 KMC 应实现同一接口并替换密钥托管与信封格式。
 */
export class LocalSm2KmcProvider implements GmKmcProvider {
  kmcId: string;
  constructor(kmcId = "local-sm2") {
    this.kmcId = kmcId;
  }

  async generateEncryptionKey(opts: { domains: string[]; commonName?: string }): Promise<GmKmcKeyResult> {
    const privateKeyPem = await generateSm2PrivateKey();
    const publicKeyPem = await getSm2PublicKeyPem(privateKeyPem);
    const csr = await createSm2Csr({
      domains: opts.domains,
      commonName: opts.commonName || opts.domains[0],
      privateKeyPem,
    });
    return {
      kmcId: this.kmcId,
      privateKeyPem,
      publicKeyPem,
      csrPem: csr.csrPem,
    };
  }

  async createEnvelope(opts: { privateKeyPem: string; recipientPublicKeyPem: string }): Promise<GmKmcEnvelope> {
    const encrypted = await sm2Encrypt({ publicKeyPem: opts.recipientPublicKeyPem, data: opts.privateKeyPem });
    return {
      format: "certd-sm2-envelope-v1",
      kmcId: this.kmcId,
      encryptedPrivateKey: encrypted.toString("base64"),
    };
  }

  async openEnvelope(opts: { privateKeyPem: string; envelope: GmKmcEnvelope | string }): Promise<string> {
    const envelope: GmKmcEnvelope = typeof opts.envelope === "string" ? JSON.parse(opts.envelope) : opts.envelope;
    if (envelope.format !== "certd-sm2-envelope-v1") {
      throw new Error(`不支持的KMC信封格式：${envelope.format}`);
    }
    const decrypted = await sm2Decrypt({
      privateKeyPem: opts.privateKeyPem,
      encrypted: Buffer.from(envelope.encryptedPrivateKey, "base64"),
    });
    return decrypted.toString("utf8");
  }
}
