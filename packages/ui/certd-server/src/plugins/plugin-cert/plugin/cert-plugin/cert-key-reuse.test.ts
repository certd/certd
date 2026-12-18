import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { isPrivateKeyCompatible } from "./cert-key-reuse.js";
import { generateSm2PrivateKey } from "@certd/plugin-lib";

function rsaKey(bits = 2048, type: "pkcs1" | "pkcs8" = "pkcs8") {
  return generateKeyPairSync("rsa", {
    modulusLength: bits,
    privateKeyEncoding: { type, format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey;
}

function ecKey(curve: "prime256v1" | "secp384r1" = "prime256v1") {
  return generateKeyPairSync("ec", {
    namedCurve: curve,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey;
}

describe("cert-key-reuse", () => {
  it("按算法和长度判断旧私钥是否可复用", async () => {
    assert.equal(await isPrivateKeyCompatible(rsaKey(2048), "rsa_2048"), true);
    assert.equal(await isPrivateKeyCompatible(rsaKey(2048), "rsa_2048_pkcs1"), true);
    assert.equal(await isPrivateKeyCompatible(rsaKey(2048), "rsa_4096"), false);
    assert.equal(await isPrivateKeyCompatible(ecKey("prime256v1"), "ec_256"), true);
    assert.equal(await isPrivateKeyCompatible(ecKey("prime256v1"), "ec_384"), false);
    assert.equal(await isPrivateKeyCompatible(ecKey("secp384r1"), "ec_384"), true);
    assert.equal(await isPrivateKeyCompatible("not-a-key", "rsa_2048"), false);
  });

  it("SM2 私钥只能与 sm2 配置匹配", async () => {
    const sm2Key = await generateSm2PrivateKey();
    assert.equal(await isPrivateKeyCompatible(sm2Key, "sm2"), true);
    assert.equal(await isPrivateKeyCompatible(sm2Key, "rsa_2048"), false);
    assert.equal(await isPrivateKeyCompatible(rsaKey(2048), "sm2"), false);
  });
});
