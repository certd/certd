import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKUP_ENVELOPE_FOOTER_MAGIC, BACKUP_ENVELOPE_MAGIC, createBackupEnvelope, inspectBackupEnvelope, isBackupEnvelope, verifyBackupEnvelope } from "./envelope.js";
import { decodeCborDeterministic, encodeCborDeterministic } from "./envelope-cbor.js";
import { buildPublicKeyUnprotectedHeader, parseCoseSign1 } from "./envelope-cose.js";
import { createBackupSigningKey } from "./signing.js";

async function withTempDir(callback: (dir: string) => Promise<void>) {
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "certd-envelope-test-"));
  try {
    await callback(tempDir);
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
}

async function createTestEnvelope(tempDir: string, payload?: Buffer, fileName = "backup.zip.cdbk") {
  const inputPath = path.join(tempDir, "payload.zip");
  const outputPath = path.join(tempDir, fileName);
  if (payload) {
    await fs.promises.writeFile(inputPath, payload);
  }
  const signingKey = createBackupSigningKey();
  const info = await createBackupEnvelope({
    inputPath,
    outputPath,
    signingKey,
    encryptionMode: "password",
    createdAt: "2026-12-31T00:00:00.000Z",
  });
  return { inputPath, outputPath, signingKey, info, payload: payload ? Buffer.from(payload) : await fs.promises.readFile(inputPath) };
}

async function rewriteCose(filePath: string, mutate: (coseBytes: Buffer) => Buffer) {
  const data = await fs.promises.readFile(filePath);
  const payloadLength = Number(data.readBigUInt64BE(10));
  const payloadEnd = 18 + payloadLength;
  const coseLength = data.readUInt32BE(payloadEnd);
  const coseStart = payloadEnd + 4;
  const coseBytes = data.subarray(coseStart, coseStart + coseLength);
  const nextCose = mutate(Buffer.from(coseBytes));
  const nextLength = Buffer.alloc(4);
  nextLength.writeUInt32BE(nextCose.length, 0);
  await fs.promises.writeFile(filePath, Buffer.concat([data.subarray(0, payloadEnd), nextLength, nextCose, BACKUP_ENVELOPE_FOOTER_MAGIC]));
}

describe("备份 Envelope 确定性 CBOR 与 COSE", () => {
  it("确定性编码按 RFC8949 map key 顺序排序并拒绝非规范输入", () => {
    const value = new Map<any, any>([
      [100, "a"],
      [10, "b"],
      [-1, "c"],
      ["z", "d"],
      ["aa", "e"],
    ]);
    const encoded = encodeCborDeterministic(value);
    const decoded = decodeCborDeterministic(encoded) as Map<any, any>;
    assert.equal(decoded.get(100), "a");
    assert.equal(decoded.get(10), "b");
    assert.equal(decoded.get(-1), "c");
    assert.equal(decoded.get("z"), "d");
    assert.equal(decoded.get("aa"), "e");
    assert.equal(encodeCborDeterministic(decoded).equals(encoded), true);
    assert.equal(encoded[1], 0x0a);

    assert.throws(() => decodeCborDeterministic(Buffer.from("a2186461610a6162", "hex")), /排序|重复/);
    assert.throws(() => decodeCborDeterministic(Buffer.from("a201020103", "hex")), /排序|重复/);
    assert.throws(() => decodeCborDeterministic(Buffer.from("9f01ff", "hex")), /不定长|保留/);
    assert.throws(() => decodeCborDeterministic(Buffer.from("1817", "hex")), /最短编码/);
    assert.throws(() => decodeCborDeterministic(Buffer.from("0102", "hex")), /尾随/);
    assert.throws(() => decodeCborDeterministic(Buffer.from("5f", "hex")), /不定长|保留/);
  });

  it("创建、解析、流式验签并提取完整 Payload，无需解密凭据", async () => {
    await withTempDir(async tempDir => {
      const payload = crypto.randomBytes(150 * 1024);
      const { outputPath, signingKey, info, payload: sourcePayload } = await createTestEnvelope(tempDir, payload);

      assert.equal(await isBackupEnvelope(outputPath), true);
      assert.equal(info.format, "envelope");
      assert.equal(info.version, 1);
      assert.equal(info.payloadLength, payload.length);
      assert.equal(info.encryptionMode, "password");
      assert.equal(info.keyId, signingKey.keyId);
      assert.equal(info.instanceId, signingKey.instanceId);
      assert.equal(info.signatureAlgorithm, "PS256");

      const file = await fs.promises.readFile(outputPath);
      assert.equal(file.subarray(0, BACKUP_ENVELOPE_MAGIC.length).equals(BACKUP_ENVELOPE_MAGIC), true);
      assert.equal(file.subarray(file.length - BACKUP_ENVELOPE_FOOTER_MAGIC.length).equals(BACKUP_ENVELOPE_FOOTER_MAGIC), true);

      const inspected = await inspectBackupEnvelope(outputPath);
      assert.equal(inspected.keyId, signingKey.keyId);
      assert.equal(inspected.payloadLength, payload.length);
      assert.equal(inspected.publicKeyPem, signingKey.publicKeyPem);

      const extractPath = path.join(tempDir, "extracted.payload");
      const verified = await verifyBackupEnvelope(outputPath, { extractToPath: extractPath });
      assert.equal(verified.valid, true);
      assert.equal(verified.verified, true);
      assert.equal(verified.payloadVerified, true);
      assert.equal(verified.reason, undefined);
      assert.deepEqual(await fs.promises.readFile(extractPath), sourcePayload);
      assert.deepEqual(await fs.promises.readFile(extractPath), payload);
    });
  });

  it("篡改 Payload、Header、Footer、长度或截断时验签失败并清理临时提取文件", async () => {
    await withTempDir(async tempDir => {
      const { outputPath } = await createTestEnvelope(tempDir, crypto.randomBytes(1024));
      const original = await fs.promises.readFile(outputPath);
      const payloadLength = Number(original.readBigUInt64BE(10));

      const cases: Array<{ name: string; mutate: (data: Buffer) => Buffer; error?: RegExp }> = [
        { name: "payload", mutate: data => Buffer.from(data.map((byte, index) => (index === 20 ? byte ^ 0xff : byte))) },
        { name: "header-magic", mutate: data => Buffer.from(data.map((byte, index) => (index === 0 ? byte ^ 0xff : byte))) },
        { name: "header-version", mutate: data => Buffer.from(data.map((byte, index) => (index === 8 ? byte ^ 0xff : byte))) },
        { name: "footer-magic", mutate: data => Buffer.from(data.map((byte, index) => (index === data.length - 1 ? byte ^ 0xff : byte))) },
        { name: "length-mismatch", mutate: data => Buffer.from(data.map((byte, index) => (index === 17 ? byte ^ 0x01 : byte))), error: /长度|大小|不完整/ },
        { name: "cose-signature", mutate: data => Buffer.from(data.map((byte, index) => (index === 18 + payloadLength + 4 + 10 ? byte ^ 0xff : byte))) },
        { name: "truncated", mutate: data => data.subarray(0, data.length - 1) },
        { name: "trailing", mutate: data => Buffer.concat([data, Buffer.from([0])]) },
      ];

      for (const item of cases) {
        const tamperedPath = path.join(tempDir, `${item.name}.cdbk`);
        await fs.promises.writeFile(tamperedPath, item.mutate(original));
        const extractPath = path.join(tempDir, `${item.name}.payload`);
        const verified = await verifyBackupEnvelope(tamperedPath, { extractToPath: extractPath });
        assert.equal(verified.valid, false, `${item.name} should be rejected`);
        assert.equal(verified.verified, false, `${item.name} should not be verified`);
        if (item.error) {
          assert.match(verified.reason || "", item.error);
        }
        assert.equal(fs.existsSync(extractPath), false, `${item.name} should clean extracted payload`);
      }
    });
  });

  it("替换 COSE 内公钥时拒绝验签", async () => {
    await withTempDir(async tempDir => {
      const { outputPath } = await createTestEnvelope(tempDir, crypto.randomBytes(1024));
      const attacker = createBackupSigningKey();
      await rewriteCose(outputPath, coseBytes => {
        const parsed = parseCoseSign1(coseBytes);
        const unprotected = buildPublicKeyUnprotectedHeader(attacker.publicKeyPem);
        const replaced = [parsed.protectedBytes, unprotected, null, parsed.signature];
        return encodeCborDeterministic(replaced as any);
      });
      const verified = await verifyBackupEnvelope(outputPath);
      assert.equal(verified.valid, false);
      assert.match(verified.reason || "", /公钥|签名|kid/);
    });
  });

  it("自签名伪造备份数学验签通过，但来源信任由签名服务独立判断", async () => {
    await withTempDir(async tempDir => {
      const inputPath = path.join(tempDir, "payload.zip");
      const outputPath = path.join(tempDir, "forged.zip.cdbk");
      await fs.promises.writeFile(inputPath, Buffer.from("forged-payload"));
      const attacker = createBackupSigningKey();
      await createBackupEnvelope({ inputPath, outputPath, signingKey: attacker, encryptionMode: "none" });
      const verified = await verifyBackupEnvelope(outputPath);
      assert.equal(verified.valid, true);
      assert.equal(verified.info?.keyId, attacker.keyId);
    });
  });

  it("拒绝空 Payload、超大限制与不是 Envelope 的文件", async () => {
    await withTempDir(async tempDir => {
      const emptyPath = path.join(tempDir, "empty.zip");
      await fs.promises.writeFile(emptyPath, Buffer.alloc(0));
      await assert.rejects(
        () =>
          createBackupEnvelope({
            inputPath: emptyPath,
            outputPath: path.join(tempDir, "empty.cdbk"),
            signingKey: createBackupSigningKey(),
            encryptionMode: "none",
          }),
        /为空/
      );

      const plainPath = path.join(tempDir, "plain.zip");
      await fs.promises.writeFile(plainPath, Buffer.from("plain"));
      assert.equal(await isBackupEnvelope(plainPath), false);
      const verified = await verifyBackupEnvelope(plainPath);
      assert.equal(verified.valid, false);

      const inputPath = path.join(tempDir, "payload.zip");
      await fs.promises.writeFile(inputPath, crypto.randomBytes(128));
      await assert.rejects(
        () =>
          createBackupEnvelope({
            inputPath,
            outputPath: path.join(tempDir, "limit.cdbk"),
            signingKey: createBackupSigningKey(),
            encryptionMode: "none",
            limits: { maxPayloadBytes: 16 },
          }),
        /超过限制/
      );
    });
  });
});
