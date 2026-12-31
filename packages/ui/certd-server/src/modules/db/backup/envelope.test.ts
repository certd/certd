import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BACKUP_ENVELOPE_FOOTER_MAGIC,
  BACKUP_ENVELOPE_MAGIC,
  buildPublicKeyUnprotectedHeader,
  createBackupEnvelope,
  decodeCborDeterministic,
  encodeCborDeterministic,
  inspectBackupEnvelope,
  isBackupEnvelope,
  parseCoseSign1,
  streamFileRange,
  verifyBackupEnvelope,
  verifyCoseSign1,
} from "./envelope.js";
import { restoreDatabaseFromBackup } from "./restore.js";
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

function manualCborHead(major: number, value: number): Buffer {
  const base = major << 5;
  if (value < 24) {
    return Buffer.from([base | value]);
  }
  if (value <= 0xff) {
    return Buffer.from([base | 24, value]);
  }
  if (value <= 0xffff) {
    const buffer = Buffer.alloc(3);
    buffer[0] = base | 25;
    buffer.writeUInt16BE(value, 1);
    return buffer;
  }
  const buffer = Buffer.alloc(5);
  buffer[0] = base | 26;
  buffer.writeUInt32BE(value, 1);
  return buffer;
}

function manualCborInt(value: number): Buffer {
  if (value >= 0) {
    return manualCborHead(0, value);
  }
  return manualCborHead(1, -1 - value);
}

function manualCborBytes(value: Buffer): Buffer {
  return Buffer.concat([manualCborHead(2, value.length), value]);
}

function manualCborText(value: string): Buffer {
  const bytes = Buffer.from(value, "utf8");
  return Buffer.concat([manualCborHead(3, bytes.length), bytes]);
}

function manualCborArray(items: Buffer[]): Buffer {
  return Buffer.concat([manualCborHead(4, items.length), ...items]);
}

function manualCborMap(entries: Array<[Buffer, Buffer]>): Buffer {
  const sorted = [...entries].sort((left, right) => Buffer.compare(left[0], right[0]));
  return Buffer.concat([manualCborHead(5, sorted.length), ...sorted.flatMap(([key, value]) => [key, value])]);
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

  it("遵循 RFC 8949 Core Deterministic Encoding 排序规则与标准测试向量", () => {
    const canonical = encodeCborDeterministic(
      new Map<any, any>([
        ["a", 1],
        ["b", [2, 3]],
      ])
    );
    assert.equal(canonical.toString("hex"), "a26161016162820203");
    const decodedCanonical = decodeCborDeterministic(canonical) as Map<any, any>;
    assert.equal(decodedCanonical.get("a"), 1);
    assert.deepEqual(decodedCanonical.get("b"), [2, 3]);

    assert.equal(encodeCborDeterministic(0).toString("hex"), "00");
    assert.equal(encodeCborDeterministic(23).toString("hex"), "17");
    assert.equal(encodeCborDeterministic(24).toString("hex"), "1818");
    assert.equal(encodeCborDeterministic(1000).toString("hex"), "1903e8");
    assert.equal(encodeCborDeterministic(-1000).toString("hex"), "3903e7");

    // Core deterministic ordering is bytewise lexicographic: key 1000 (0x1903e8) sorts before "a" (0x6161).
    // RFC 8949 §4.2.3 length-first ordering would place the shorter key "a" first, so it must be rejected.
    const coreOrdered = encodeCborDeterministic(
      new Map<any, any>([
        ["a", "text"],
        [1000, "int"],
      ])
    );
    assert.equal(coreOrdered.toString("hex"), "a21903e863696e7461616474657874");
    assert.throws(() => decodeCborDeterministic(Buffer.from("a2616164746578741903e863696e74", "hex")), /排序/);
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

  it("取消信号中止流式读取与 Envelope 校验，并清理临时提取文件", async () => {
    await withTempDir(async tempDir => {
      const { outputPath } = await createTestEnvelope(tempDir, crypto.randomBytes(150 * 1024));
      const abortedController = new AbortController();
      abortedController.abort(new Error("用户取消校验"));
      const preAbortedPath = path.join(tempDir, "pre-aborted.payload");
      const preAborted = await verifyBackupEnvelope(outputPath, { extractToPath: preAbortedPath, signal: abortedController.signal });
      assert.equal(preAborted.valid, false);
      assert.match(preAborted.reason || "", /用户取消校验/);
      assert.equal(fs.existsSync(preAbortedPath), false);

      const rangePath = path.join(tempDir, "range.bin");
      await fs.promises.writeFile(rangePath, crypto.randomBytes(256 * 1024));
      const rangeController = new AbortController();
      let chunkCount = 0;
      await assert.rejects(
        () =>
          streamFileRange(
            rangePath,
            0,
            256 * 1024,
            async () => {
              chunkCount += 1;
              rangeController.abort(new Error("流式读取已取消"));
            },
            rangeController.signal
          ),
        /流式读取已取消/
      );
      assert.equal(chunkCount, 1);

      const extractPath = path.join(tempDir, "cancel-during-verify.payload");
      const controller = new AbortController();
      const originalOpen = fs.promises.open;
      let abortedDuringWrite = false;
      (fs.promises as any).open = async (target: any, ...args: any[]) => {
        const handle = await originalOpen(target, ...args);
        if (path.resolve(String(target)) !== path.resolve(extractPath)) {
          return handle;
        }
        return new Proxy(handle, {
          get(obj: any, prop: any) {
            if (prop === "write") {
              return async (...writeArgs: any[]) => {
                const result = await obj.write(...writeArgs);
                if (!abortedDuringWrite) {
                  abortedDuringWrite = true;
                  controller.abort(new Error("校验过程中取消"));
                }
                return result;
              };
            }
            const value = obj[prop];
            return typeof value === "function" ? value.bind(obj) : value;
          },
        });
      };
      try {
        const result = await verifyBackupEnvelope(outputPath, { extractToPath: extractPath, signal: controller.signal });
        assert.equal(result.valid, false);
        assert.match(result.reason || "", /校验过程中取消/);
        assert.equal(abortedDuringWrite, true);
        assert.equal(fs.existsSync(extractPath), false);
      } finally {
        (fs.promises as any).open = originalOpen;
      }
    });
  });

  it("解析与验签之间文件被并发修改时拒绝并清理临时提取文件", async () => {
    await withTempDir(async tempDir => {
      const { outputPath } = await createTestEnvelope(tempDir, crypto.randomBytes(128 * 1024));
      const extractPath = path.join(tempDir, "concurrent.payload");
      const originalOpen = fs.promises.open;
      let targetOpenCount = 0;
      let modifying = false;
      (fs.promises as any).open = async (target: any, ...args: any[]) => {
        if (path.resolve(String(target)) === path.resolve(outputPath) && !modifying) {
          targetOpenCount += 1;
          if (targetOpenCount === 2) {
            modifying = true;
            try {
              const current = await fs.promises.readFile(outputPath);
              await fs.promises.writeFile(outputPath, Buffer.concat([current, Buffer.from([0])]));
            } finally {
              modifying = false;
            }
          }
        }
        return await originalOpen(target, ...args);
      };
      try {
        const result = await verifyBackupEnvelope(outputPath, { extractToPath: extractPath });
        assert.equal(result.valid, false);
        assert.match(result.reason || "", /修改/);
        assert.equal(fs.existsSync(extractPath), false);
      } finally {
        (fs.promises as any).open = originalOpen;
      }
    });
  });

  it("与独立手工构造的 COSE 实现双向交叉验证", async () => {
    await withTempDir(async tempDir => {
      const signingKey = createBackupSigningKey();
      const payload = Buffer.from("independent-cose-payload", "utf8");
      const payloadPath = path.join(tempDir, "payload.bin");
      await fs.promises.writeFile(payloadPath, payload);
      const instanceId = "inst-0123456789abcdef";
      const createdAt = "2026-12-31T00:00:00.000Z";
      const kid = crypto
        .createHash("sha256")
        .update(crypto.createPublicKey(signingKey.publicKeyPem).export({ type: "spki", format: "der" }))
        .digest();
      const labels = ["certd.format_version", "certd.instance_id", "certd.encryption_mode", "certd.payload_length", "certd.created_at"];
      const protectedBytes = manualCborMap([
        [manualCborInt(1), manualCborInt(-37)],
        [manualCborInt(2), manualCborArray(labels.map(label => manualCborText(label)))],
        [manualCborInt(3), manualCborText("application/vnd.certd.backup-envelope")],
        [manualCborInt(4), manualCborBytes(kid)],
        [manualCborText("certd.format_version"), manualCborInt(1)],
        [manualCborText("certd.instance_id"), manualCborText(instanceId)],
        [manualCborText("certd.encryption_mode"), manualCborText("none")],
        [manualCborText("certd.payload_length"), manualCborInt(payload.length)],
        [manualCborText("certd.created_at"), manualCborText(createdAt)],
      ]);
      const jwk = crypto.createPublicKey(signingKey.publicKeyPem).export({ format: "jwk" }) as { n: string; e: string };
      const unprotectedBytes = manualCborMap([
        [
          manualCborText("certd.public_key"),
          manualCborMap([
            [manualCborInt(1), manualCborInt(3)],
            [manualCborInt(-1), manualCborBytes(Buffer.from(jwk.n, "base64url"))],
            [manualCborInt(-2), manualCborBytes(Buffer.from(jwk.e, "base64url"))],
          ]),
        ],
      ]);
      const envelopeHeader = Buffer.concat([Buffer.from("CDBKENV1", "ascii"), Buffer.from([0, 1]), Buffer.alloc(8)]);
      envelopeHeader.writeBigUInt64BE(BigInt(payload.length), 10);
      const externalAad = Buffer.concat([Buffer.from("CERTD-BACKUP-ENVELOPE-V1", "ascii"), envelopeHeader]);
      const sigStructure = manualCborArray([manualCborText("Signature1"), manualCborBytes(protectedBytes), manualCborBytes(externalAad), manualCborBytes(payload)]);
      const signature = crypto.sign("sha256", sigStructure, {
        key: signingKey.privateKeyPem,
        padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
        saltLength: 32,
      });
      const independentCose = manualCborArray([manualCborBytes(protectedBytes), unprotectedBytes, Buffer.from([0xf6]), manualCborBytes(signature)]);
      const parsed = await verifyCoseSign1({ coseBytes: independentCose, payloadPath, externalAad });
      assert.equal(parsed.keyId, signingKey.keyId);
      assert.equal(parsed.metadata.instanceId, instanceId);
      assert.equal(parsed.metadata.payloadLength, payload.length);
      assert.equal(parsed.metadata.encryptionMode, "none");
      assert.equal(parsed.protectedBytes.equals(protectedBytes), true);

      const envelopePath = path.join(tempDir, "reverse.zip.cdbk");
      await createBackupEnvelope({ inputPath: payloadPath, outputPath: envelopePath, signingKey, encryptionMode: "none", instanceId, createdAt });
      const fileBytes = await fs.promises.readFile(envelopePath);
      const fileHeader = fileBytes.subarray(0, 18);
      const filePayloadLength = Number(fileHeader.readBigUInt64BE(10));
      const filePayload = fileBytes.subarray(18, 18 + filePayloadLength);
      const fileCoseLength = fileBytes.readUInt32BE(18 + filePayloadLength);
      const fileCose = fileBytes.subarray(18 + filePayloadLength + 4, 18 + filePayloadLength + 4 + fileCoseLength);
      const ourCose = parseCoseSign1(fileCose);
      const reverseSigStructure = manualCborArray([
        manualCborText("Signature1"),
        manualCborBytes(ourCose.protectedBytes),
        manualCborBytes(Buffer.concat([Buffer.from("CERTD-BACKUP-ENVELOPE-V1", "ascii"), fileHeader])),
        manualCborBytes(filePayload),
      ]);
      const reverseValid = crypto.verify(
        "sha256",
        reverseSigStructure,
        {
          key: crypto.createPublicKey(ourCose.publicKeyPem),
          padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
          saltLength: 32,
        },
        ourCose.signature
      );
      assert.equal(reverseValid, true);
    });
  });

  it("恢复超时或外部取消会中止外层 Envelope 扫描并清理临时目录", async () => {
    await withTempDir(async tempDir => {
      const { outputPath } = await createTestEnvelope(tempDir, crypto.randomBytes(128 * 1024));
      const logger = { info() {}, warn() {}, error() {} } as any;
      const originalOpen = fs.promises.open;
      let delayedRead = false;
      (fs.promises as any).open = async (target: any, ...args: any[]) => {
        const handle = await originalOpen(target, ...args);
        if (path.resolve(String(target)) !== path.resolve(outputPath)) {
          return handle;
        }
        return new Proxy(handle, {
          get(obj: any, prop: any) {
            if (prop === "read") {
              return async (...readArgs: any[]) => {
                if (!delayedRead && readArgs[3] === 18) {
                  delayedRead = true;
                  await new Promise(resolve => setTimeout(resolve, 120));
                }
                return await obj.read(...readArgs);
              };
            }
            const value = obj[prop];
            return typeof value === "function" ? value.bind(obj) : value;
          },
        });
      };
      const beforeTemp = new Set((await fs.promises.readdir(os.tmpdir())).filter(name => name.startsWith("certd_db_restore_")));
      try {
        await assert.rejects(
          () =>
            restoreDatabaseFromBackup({
              filePath: outputPath,
              config: { type: "sqlite", database: path.join(tempDir, "timeout.sqlite") } as any,
              timeoutMs: 25,
              logger,
            }),
          /数据库恢复超时/
        );
        assert.equal(delayedRead, true);

        delayedRead = false;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error("测试取消恢复")), 25);
        try {
          await assert.rejects(
            () =>
              restoreDatabaseFromBackup({
                filePath: outputPath,
                config: { type: "sqlite", database: path.join(tempDir, "cancel.sqlite") } as any,
                timeoutMs: 5000,
                signal: controller.signal,
                logger,
              }),
            /测试取消恢复/
          );
        } finally {
          clearTimeout(timer);
        }
      } finally {
        (fs.promises as any).open = originalOpen;
      }
      const afterTemp = (await fs.promises.readdir(os.tmpdir())).filter(name => name.startsWith("certd_db_restore_") && !beforeTemp.has(name));
      assert.deepEqual(afterTemp, []);
    });
  });
});
