import assert from "node:assert/strict";
import {
  generateSm2PrivateKey,
  generateSm4Key,
  sm2Decrypt,
  sm2Encrypt,
  sm3Digest,
  sm3Hmac,
  sm4Decrypt,
  sm4Encrypt,
} from "@certd/plugin-lib";

describe("SM 算法基础能力", () => {
  it("SM3 标准向量", () => {
    assert.equal(sm3Digest("abc").toString("hex"), "66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0");
    assert.equal(sm3Digest(Buffer.from("abc")).toString("hex"), "66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0");
    assert.notEqual(sm3Hmac("key", "abc").toString("hex"), sm3Digest("abc").toString("hex"));
  });

  it("SM4 ECB 标准向量", () => {
    const key = Buffer.from("0123456789abcdeffedcba9876543210", "hex");
    const data = Buffer.from("0123456789abcdeffedcba9876543210", "hex");
    const encrypted = sm4Encrypt({ key, data, mode: "ecb", padding: false });
    assert.equal(encrypted.data.toString("hex"), "681edf34d206965e86b3e94f536e4246");
    const decrypted = sm4Decrypt({ key, encrypted: encrypted.data, mode: "ecb", padding: false });
    assert.deepEqual(decrypted, data);
  });

  it("SM4 CBC/CTR/GCM 加解密及 GCM 篡改检测", () => {
    const key = generateSm4Key();
    const data = Buffer.from("certd sm4 test data");
    for (const mode of ["cbc", "ctr"] as const) {
      const result = sm4Encrypt({ key, data, mode });
      assert.deepEqual(sm4Decrypt({ key, encrypted: result.data, mode, iv: result.iv }), data);
    }
    const gcm = sm4Encrypt({ key, data, mode: "gcm", aad: "certd-aad" });
    assert.equal(gcm.authTag?.length, 16);
    assert.deepEqual(sm4Decrypt({ key, encrypted: gcm.data, mode: "gcm", iv: gcm.iv, authTag: gcm.authTag, aad: "certd-aad" }), data);
    const tampered = Buffer.from(gcm.data);
    tampered[0] ^= 0x01;
    assert.throws(() => sm4Decrypt({ key, encrypted: tampered, mode: "gcm", iv: gcm.iv, authTag: gcm.authTag, aad: "certd-aad" }));
  });

  it("SM2 公钥加密与私钥解密", async () => {
    const privateKeyPem = await generateSm2PrivateKey();
    const publicKeyPem = (await import("node:crypto")).createPublicKey(privateKeyPem).export({ type: "spki", format: "pem" }).toString();
    const plain = Buffer.from("certd sm2 encrypt test");
    const encrypted = await sm2Encrypt({ publicKeyPem, data: plain });
    assert.deepEqual(await sm2Decrypt({ privateKeyPem, encrypted }), plain);
    await assert.rejects(() => sm2Decrypt({ privateKeyPem: "invalid", encrypted }));
  });
});
