import crypto from "node:crypto";
import { Transform } from "node:stream";

export const WINZIP_AES_VENDOR_ID = "AE";
export const WINZIP_AES_VERSION_AE2 = 2;
export const WINZIP_AES_STRENGTH_AES256 = 3;

export type WinZipAesKeys = {
  encryptionKey: Buffer;
  authenticationKey: Buffer;
  passwordVerifier: Buffer;
};

export function deriveWinZipAes256Keys(password: string, salt: Buffer): WinZipAesKeys {
  const derived = crypto.pbkdf2Sync(Buffer.from(password, "utf8"), salt, 1000, 66, "sha1");
  return {
    encryptionKey: derived.subarray(0, 32),
    authenticationKey: derived.subarray(32, 64),
    passwordVerifier: derived.subarray(64, 66),
  };
}

export class WinZipAesCtrTransform extends Transform {
  private ecb: crypto.Cipher;
  private counter = Buffer.alloc(16);
  private keystream = Buffer.alloc(0);
  private keystreamOffset = 16;

  constructor(encryptionKey: Buffer) {
    super();
    this.ecb = crypto.createCipheriv("aes-256-ecb", encryptionKey, null);
    this.ecb.setAutoPadding(false);
    this.counter.writeUInt32LE(1, 0);
  }

  private nextBlock() {
    this.keystream = Buffer.from(this.ecb.update(this.counter));
    this.keystreamOffset = 0;
    for (let i = 0; i < 16; i++) {
      this.counter[i] = (this.counter[i] + 1) & 0xff;
      if (this.counter[i] !== 0) {
        break;
      }
    }
  }

  override _transform(chunk: Buffer, encoding: BufferEncoding, callback: (error?: Error | null, data?: any) => void) {
    const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const output = Buffer.allocUnsafe(input.length);
    for (let i = 0; i < input.length; i++) {
      if (this.keystreamOffset >= 16) {
        this.nextBlock();
      }
      output[i] = input[i] ^ this.keystream[this.keystreamOffset++];
    }
    callback(null, output);
  }
}

export function buildWinZipAesExtra(actualCompressionMethod: number): Buffer {
  const extra = Buffer.alloc(11);
  extra.writeUInt16LE(0x9901, 0);
  extra.writeUInt16LE(7, 2);
  extra.writeUInt16LE(WINZIP_AES_VERSION_AE2, 4);
  extra.write(WINZIP_AES_VENDOR_ID, 6, "ascii");
  extra.writeUInt8(WINZIP_AES_STRENGTH_AES256, 8);
  extra.writeUInt16LE(actualCompressionMethod, 9);
  return extra;
}
