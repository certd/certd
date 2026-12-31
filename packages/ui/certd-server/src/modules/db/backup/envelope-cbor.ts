export type CborValue = null | boolean | number | bigint | string | Buffer | CborValue[] | Map<CborValue, CborValue>;

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_UINT64 = 0xffffffffffffffffn;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function encodeHead(major: number, value: bigint): Buffer {
  if (value < 0n || value > MAX_UINT64) {
    throw new Error("CBOR整数超出uint64范围");
  }
  const base = major << 5;
  if (value < 24n) {
    return Buffer.from([base | Number(value)]);
  }
  if (value <= 0xffn) {
    return Buffer.from([base | 24, Number(value)]);
  }
  if (value <= 0xffffn) {
    const buffer = Buffer.alloc(3);
    buffer[0] = base | 25;
    buffer.writeUInt16BE(Number(value), 1);
    return buffer;
  }
  if (value <= 0xffffffffn) {
    const buffer = Buffer.alloc(5);
    buffer[0] = base | 26;
    buffer.writeUInt32BE(Number(value), 1);
    return buffer;
  }
  const buffer = Buffer.alloc(9);
  buffer[0] = base | 27;
  buffer.writeBigUInt64BE(value, 1);
  return buffer;
}

function toIntegerBigInt(value: number | bigint): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  if (!Number.isSafeInteger(value)) {
    throw new Error("CBOR整数必须是安全整数");
  }
  return BigInt(value);
}

function encodeMapKey(key: CborValue): { key: CborValue; encoded: Buffer } {
  if (typeof key !== "string" && typeof key !== "number" && typeof key !== "bigint") {
    throw new Error("CBOR map key类型不支持");
  }
  return { key, encoded: encodeCborValue(key) };
}

function encodeCborValue(value: CborValue): Buffer {
  if (value === null) {
    return Buffer.from([0xf6]);
  }
  if (value === true) {
    return Buffer.from([0xf5]);
  }
  if (value === false) {
    return Buffer.from([0xf4]);
  }
  if (typeof value === "number" || typeof value === "bigint") {
    const integer = toIntegerBigInt(value);
    if (integer >= 0n) {
      return encodeHead(0, integer);
    }
    return encodeHead(1, -1n - integer);
  }
  if (typeof value === "string") {
    const bytes = Buffer.from(textEncoder.encode(value));
    return Buffer.concat([encodeHead(3, BigInt(bytes.length)), bytes]);
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
    return Buffer.concat([encodeHead(2, BigInt(bytes.length)), bytes]);
  }
  if (Array.isArray(value)) {
    const items = value.map(encodeCborValue);
    return Buffer.concat([encodeHead(4, BigInt(items.length)), ...items]);
  }
  if (value instanceof Map) {
    const entries = Array.from(value.entries()).map(([key, item]) => {
      const encodedKey = encodeMapKey(key);
      return {
        encodedKey: encodedKey.encoded,
        encodedValue: encodeCborValue(item),
      };
    });
    entries.sort((left, right) => Buffer.compare(left.encodedKey, right.encodedKey));
    for (let index = 1; index < entries.length; index++) {
      if (entries[index - 1].encodedKey.equals(entries[index].encodedKey)) {
        throw new Error("CBOR map包含重复key");
      }
    }
    return Buffer.concat([encodeHead(5, BigInt(entries.length)), ...entries.flatMap(entry => [entry.encodedKey, entry.encodedValue])]);
  }
  throw new Error("CBOR值类型不支持");
}

export function encodeCborDeterministic(value: CborValue): Buffer {
  return encodeCborValue(value);
}

export function encodeCborByteStringHeader(length: number | bigint): Buffer {
  const integer = toIntegerBigInt(length);
  if (integer < 0n) {
    throw new Error("CBOR字节串长度不能为负数");
  }
  return encodeHead(2, integer);
}

type DecodeState = {
  buffer: Buffer;
  offset: number;
  depth: number;
  remainingItems: number;
};

const MAX_DEPTH = 16;
const MAX_ITEMS = 1024;

function readArgument(state: DecodeState, initialByte: number): bigint {
  const additional = initialByte & 0x1f;
  if (additional < 24) {
    return BigInt(additional);
  }
  if (additional === 24) {
    if (state.offset + 1 > state.buffer.length) {
      throw new Error("CBOR数据不完整");
    }
    const value = state.buffer.readUInt8(state.offset);
    state.offset += 1;
    if (value < 24) {
      throw new Error("CBOR整数未使用最短编码");
    }
    return BigInt(value);
  }
  if (additional === 25) {
    if (state.offset + 2 > state.buffer.length) {
      throw new Error("CBOR数据不完整");
    }
    const value = state.buffer.readUInt16BE(state.offset);
    state.offset += 2;
    if (value <= 0xff) {
      throw new Error("CBOR整数未使用最短编码");
    }
    return BigInt(value);
  }
  if (additional === 26) {
    if (state.offset + 4 > state.buffer.length) {
      throw new Error("CBOR数据不完整");
    }
    const value = state.buffer.readUInt32BE(state.offset);
    state.offset += 4;
    if (value <= 0xffff) {
      throw new Error("CBOR整数未使用最短编码");
    }
    return BigInt(value);
  }
  if (additional === 27) {
    if (state.offset + 8 > state.buffer.length) {
      throw new Error("CBOR数据不完整");
    }
    const value = state.buffer.readBigUInt64BE(state.offset);
    state.offset += 8;
    if (value <= 0xffffffffn) {
      throw new Error("CBOR整数未使用最短编码");
    }
    return value;
  }
  throw new Error("CBOR不支持不定长、保留或浮点编码");
}

function readLength(state: DecodeState, initialByte: number): number {
  const length = readArgument(state, initialByte);
  if (length > MAX_SAFE_BIGINT) {
    throw new Error("CBOR长度超出安全整数范围");
  }
  return Number(length);
}

function toDecodedInteger(value: bigint): number | bigint {
  if (value <= MAX_SAFE_BIGINT && value >= MIN_SAFE_BIGINT) {
    return Number(value);
  }
  return value;
}

function decodeCborValue(state: DecodeState): CborValue {
  if (state.depth > MAX_DEPTH) {
    throw new Error("CBOR嵌套层级超过限制");
  }
  if (state.remainingItems <= 0) {
    throw new Error("CBOR元素数量超过限制");
  }
  state.remainingItems -= 1;
  if (state.offset >= state.buffer.length) {
    throw new Error("CBOR数据不完整");
  }
  const initialByte = state.buffer[state.offset];
  state.offset += 1;
  const major = initialByte >> 5;
  if (major === 0) {
    return toDecodedInteger(readArgument(state, initialByte));
  }
  if (major === 1) {
    const argument = readArgument(state, initialByte);
    if (argument > MAX_UINT64) {
      throw new Error("CBOR负整数超出范围");
    }
    return toDecodedInteger(-1n - argument);
  }
  if (major === 2) {
    const length = readLength(state, initialByte);
    if (state.offset + length > state.buffer.length) {
      throw new Error("CBOR字节串不完整");
    }
    const value = Buffer.from(state.buffer.subarray(state.offset, state.offset + length));
    state.offset += length;
    return value;
  }
  if (major === 3) {
    const length = readLength(state, initialByte);
    if (state.offset + length > state.buffer.length) {
      throw new Error("CBOR文本串不完整");
    }
    const bytes = state.buffer.subarray(state.offset, state.offset + length);
    state.offset += length;
    try {
      return textDecoder.decode(bytes);
    } catch (e) {
      throw new Error("CBOR文本串UTF-8编码无效");
    }
  }
  if (major === 4) {
    const length = readLength(state, initialByte);
    state.depth += 1;
    const values: CborValue[] = [];
    for (let index = 0; index < length; index++) {
      values.push(decodeCborValue(state));
    }
    state.depth -= 1;
    return values;
  }
  if (major === 5) {
    const length = readLength(state, initialByte);
    state.depth += 1;
    const map = new Map<CborValue, CborValue>();
    let previousKeyEncoding: Buffer | null = null;
    for (let index = 0; index < length; index++) {
      const keyStart = state.offset;
      const key = decodeCborValue(state);
      if (typeof key !== "string" && typeof key !== "number" && typeof key !== "bigint") {
        throw new Error("CBOR map key类型不支持");
      }
      const encodedKey = state.buffer.subarray(keyStart, state.offset);
      if (previousKeyEncoding && Buffer.compare(previousKeyEncoding, encodedKey) >= 0) {
        throw new Error("CBOR map key未按确定性规则排序或存在重复");
      }
      previousKeyEncoding = encodedKey;
      const value = decodeCborValue(state);
      map.set(key, value);
    }
    state.depth -= 1;
    return map;
  }
  if (major === 7) {
    const additional = initialByte & 0x1f;
    if (additional === 20) {
      return false;
    }
    if (additional === 21) {
      return true;
    }
    if (additional === 22) {
      return null;
    }
    throw new Error("CBOR不支持的简单值或浮点编码");
  }
  throw new Error("CBOR不支持的major type");
}

export function decodeCborDeterministic(data: Uint8Array): CborValue {
  const state: DecodeState = {
    buffer: Buffer.isBuffer(data) ? data : Buffer.from(data),
    offset: 0,
    depth: 0,
    remainingItems: MAX_ITEMS,
  };
  const value = decodeCborValue(state);
  if (state.offset !== state.buffer.length) {
    throw new Error("CBOR包含尾随数据");
  }
  return value;
}
