import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Encryptor } from "./encryptor.js";

describe("Encryptor SM4/AES compatibility", () => {
  const secret = Buffer.alloc(32, 7).toString("base64");

  it("显式 SM4-GCM 加密且可解密", () => {
    const encryptor = new Encryptor(secret, "base64", "sm4-gcm");
    const encrypted = encryptor.encrypt("certd-secret");
    assert.ok(encrypted.startsWith("v2:sm4-gcm:"));
    assert.equal(encryptor.decrypt(encrypted), "certd-secret");
  });

  it("默认保持 AES，避免集群节点产生混合密文", () => {
    const encryptor = new Encryptor(secret);
    const encrypted = encryptor.encrypt("default-aes");
    assert.ok(!encrypted.startsWith("v2:"));
    assert.equal(encryptor.decrypt(encrypted), "default-aes");
  });

  it("可显式使用 AES，并兼容旧 AES 密文格式", () => {
    const aes = new Encryptor(secret, "base64", "aes-256-cbc");
    const encrypted = aes.encrypt("legacy-data");
    assert.ok(!encrypted.startsWith("v2:"));
    assert.equal(aes.decrypt(encrypted), "legacy-data");

    const oldEncryptor = new Encryptor(secret);
    assert.equal(oldEncryptor.decrypt(encrypted), "legacy-data");
  });

  it("SM4-GCM 密文被篡改时解密失败", () => {
    const encryptor = new Encryptor(secret, "base64", "sm4-gcm");
    const encrypted = encryptor.encrypt("tamper-check");
    const parts = encrypted.split(":");
    const data = Buffer.from(parts[4], "hex");
    data[0] ^= 0x01;
    parts[4] = data.toString("hex");
    assert.throws(() => encryptor.decrypt(parts.join(":")));
  });

  it("旧 AES 密文可被 SM4 默认实例解密", () => {
    const iv = crypto.randomBytes(16);
    const key = Buffer.from(secret, "base64");
    const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
    const encrypted = Buffer.concat([cipher.update("old-format", "utf8"), cipher.final()]);
    const oldText = `${iv.toString("hex")}:${encrypted.toString("hex")}`;
    assert.equal(new Encryptor(secret, "base64", "sm4-gcm").decrypt(oldText), "old-format");
  });
});
