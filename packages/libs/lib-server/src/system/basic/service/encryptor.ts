import crypto from "crypto";

export type EncryptorAlgorithm = "auto" | "sm4-gcm" | "aes-256-cbc";

const SM4_PREFIX = "v2:sm4-gcm:";

export class Encryptor {
  secretKey: Buffer;
  algorithm: EncryptorAlgorithm;
  constructor(encryptSecret: string, encoding: BufferEncoding = "base64", algorithm?: EncryptorAlgorithm) {
    this.secretKey = Buffer.from(encryptSecret, encoding);
    this.algorithm = algorithm || this.resolveDefaultAlgorithm();
  }

  private resolveDefaultAlgorithm(): EncryptorAlgorithm {
    const value = String(process.env.CERTD_ENCRYPT_ALGORITHM || "").trim();
    if (!value) {
      // 默认保持 AES，SM4-GCM 通过部署环境统一配置，避免集群节点因 OpenSSL 能力不同产生混合密文
      return "aes-256-cbc";
    }
    if (!["auto", "sm4-gcm", "aes-256-cbc"].includes(value)) {
      throw new Error(`不支持的加密算法配置：${value}`);
    }
    return value as EncryptorAlgorithm;
  }

  private supportsSm4() {
    return crypto.getCiphers().includes("sm4-gcm") && crypto.getHashes().includes("sm3");
  }

  private getSm4Key() {
    return crypto.createHash("sm3").update(this.secretKey).update("certd:sm4:key:v1").digest().subarray(0, 16);
  }

  private encryptSm4(text: string) {
    const iv = crypto.randomBytes(12);
    const cipher: any = crypto.createCipheriv("sm4-gcm", this.getSm4Key(), iv);
    const encrypted = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${SM4_PREFIX}${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
  }

  private decryptSm4(encryptedText: string) {
    const parts = encryptedText.split(":");
    if (parts.length !== 5) {
      throw new Error("国密密文格式无效");
    }
    const iv = Buffer.from(parts[2], "hex");
    const authTag = Buffer.from(parts[3], "hex");
    const encrypted = Buffer.from(parts[4], "hex");
    if (iv.length !== 12 || authTag.length !== 16) {
      throw new Error("国密密文参数无效");
    }
    const decipher: any = crypto.createDecipheriv("sm4-gcm", this.getSm4Key(), iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  }

  private encryptAes(text: string) {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv("aes-256-cbc", this.secretKey, iv);
    let encrypted = cipher.update(text);
    encrypted = Buffer.concat([encrypted, cipher.final()]);
    return iv.toString("hex") + ":" + encrypted.toString("hex");
  }

  private decryptAes(encryptedText: string) {
    const textParts = encryptedText.split(":");
    const iv = Buffer.from(textParts.shift(), "hex");
    const encrypted = Buffer.from(textParts.join(":"), "hex");
    const decipher = crypto.createDecipheriv("aes-256-cbc", this.secretKey, iv);
    let decrypted = decipher.update(encrypted);
    decrypted = Buffer.concat([decrypted, decipher.final()]);
    return decrypted.toString();
  }

  // 加密函数
  encrypt(text: string) {
    if (this.algorithm === "aes-256-cbc") {
      return this.encryptAes(text);
    }
    if (this.algorithm === "sm4-gcm") {
      if (!this.supportsSm4()) {
        throw new Error("当前运行环境不支持SM4-GCM/SM3，无法使用国密加密");
      }
      return this.encryptSm4(text);
    }
    if (this.supportsSm4()) {
      return this.encryptSm4(text);
    }
    return this.encryptAes(text);
  }

  // 解密函数
  decrypt(encryptedText: string) {
    if (encryptedText.startsWith(SM4_PREFIX)) {
      if (!this.supportsSm4()) {
        throw new Error("当前运行环境不支持SM4-GCM/SM3，无法解密国密数据");
      }
      return this.decryptSm4(encryptedText);
    }
    return this.decryptAes(encryptedText);
  }
}
