const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    if (c & 1) {
      c = 0xedb88320 ^ (c >>> 1);
    } else {
      c = c >>> 1;
    }
  }
  CRC_TABLE[n] = c >>> 0;
}

export function crc32Update(crc: number, byte: number) {
  return ((crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff]) >>> 0;
}

export class Crc32 {
  private value = 0xffffffff;

  update(chunk: Buffer) {
    let crc = this.value;
    for (let i = 0; i < chunk.length; i++) {
      crc = crc32Update(crc, chunk[i]);
    }
    this.value = crc;
  }

  digest() {
    return (this.value ^ 0xffffffff) >>> 0;
  }
}

export function crc32Buffer(buffer: Buffer) {
  const crc = new Crc32();
  crc.update(buffer);
  return crc.digest();
}
