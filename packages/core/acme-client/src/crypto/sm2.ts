// @ts-nocheck
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import net from 'net';

export const SM2_DEFAULT_USER_ID = '1234567812345678';
export const SM2_JWS_ALGORITHM = 'SM2-with-SM3';
export const SM2_JWS_COMPAT_ALGORITHMS = [SM2_JWS_ALGORITHM, 'SM2withSM3', 'SM2'];
export const SM2_JWS_SIGNATURE_ENCODING = 'r||s';
const SM2_CURVE_OID = Buffer.from('06082a811ccf5501822d', 'hex');
const SM2_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a811ccf5501822d03420004', 'hex');

function runOpenSsl(args) {
    return execFileSync(process.env.OPENSSL_BIN || 'openssl', args, {
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
}

function getPublicKeyDer(keyPem) {
    try {
        return crypto.createPublicKey(keyPem).export({ type: 'spki', format: 'der' });
    } catch (e) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'certd-sm2-pub-'));
        try {
            const keyPath = path.join(dir, 'key.pem');
            const pubPath = path.join(dir, 'pub.der');
            fs.writeFileSync(keyPath, keyPem);
            runOpenSsl(['pkey', '-in', keyPath, '-pubout', '-outform', 'DER', '-out', pubPath]);
            return fs.readFileSync(pubPath);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
}

export function getSm2PublicKeyPem(privateKeyPem) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'certd-sm2-pubpem-'));
    try {
        const keyPath = path.join(dir, 'key.pem');
        const pubPath = path.join(dir, 'pub.pem');
        fs.writeFileSync(keyPath, privateKeyPem);
        runOpenSsl(['pkey', '-in', keyPath, '-pubout', '-out', pubPath]);
        return fs.readFileSync(pubPath, 'utf8');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

export function createSm2PrivateKey() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'certd-sm2-key-'));
    try {
        const keyPath = path.join(dir, 'key.pem');
        runOpenSsl(['genpkey', '-algorithm', 'SM2', '-out', keyPath]);
        return fs.readFileSync(keyPath);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

export function isSm2Key(keyPem) {
    try {
        const spki = getPublicKeyDer(keyPem);
        return spki.includes(SM2_CURVE_OID);
    } catch (e) {
        return false;
    }
}

export function createSm2Jwk(keyPem) {
    const spki = getPublicKeyDer(keyPem);
    if (spki.length !== 91 || spki[26] !== 0x04) {
        throw new Error('Unable to encode SM2 public key as JWK');
    }
    return {
        kty: 'EC',
        crv: 'sm2p256v1',
        x: spki.subarray(27, 59).toString('base64url'),
        y: spki.subarray(59, 91).toString('base64url'),
    };
}

export function sm2JwkToPublicKeyPem(jwk) {
    const x = Buffer.from(jwk.x, 'base64url');
    const y = Buffer.from(jwk.y, 'base64url');
    if (x.length !== 32 || y.length !== 32) {
        throw new Error('Invalid SM2 JWK coordinates');
    }
    const der = Buffer.concat([SM2_SPKI_PREFIX, x, y]);
    const body = der.toString('base64').match(/.{1,64}/g)?.join('\n') || '';
    return `-----BEGIN PUBLIC KEY-----\n${body}\n-----END PUBLIC KEY-----\n`;
}

function readDerLength(buf, offset) {
    const first = buf[offset];
    if (first === undefined) {
        throw new Error('Invalid DER length');
    }
    if (first < 0x80) {
        return { length: first, next: offset + 1 };
    }
    const count = first & 0x7f;
    if (count === 0 || count > 4) {
        throw new Error('Unsupported DER length');
    }
    let length = 0;
    for (let i = 0; i < count; i++) {
        length = (length << 8) | buf[offset + 1 + i];
    }
    return { length, next: offset + 1 + count };
}

function parseDerInteger(buf, offset) {
    if (buf[offset] !== 0x02) {
        throw new Error('Invalid DER integer');
    }
    const { length, next } = readDerLength(buf, offset + 1);
    const bytes = buf.subarray(next, next + length);
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) {
        start++;
    }
    return { bytes: bytes.subarray(start), next: next + length };
}

export function derToRawSm2Signature(signatureDer) {
    const der = Buffer.isBuffer(signatureDer) ? signatureDer : Buffer.from(signatureDer);
    if (der.length < 6 || der[0] !== 0x30) {
        throw new Error('Invalid SM2 DER signature');
    }
    const { next } = readDerLength(der, 1);
    const r = parseDerInteger(der, next);
    const s = parseDerInteger(der, r.next);
    if (r.bytes.length > 32 || s.bytes.length > 32) {
        throw new Error('SM2 signature integer too long');
    }
    const raw = Buffer.alloc(64);
    r.bytes.copy(raw, 32 - r.bytes.length);
    s.bytes.copy(raw, 64 - s.bytes.length);
    return raw;
}

export function signSm2Jws(privateKeyPem, data, userId = SM2_DEFAULT_USER_ID) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'certd-sm2-jws-'));
    try {
        const keyPath = path.join(dir, 'key.pem');
        const dataPath = path.join(dir, 'data.bin');
        const sigPath = path.join(dir, 'sig.der');
        fs.writeFileSync(keyPath, privateKeyPem);
        fs.writeFileSync(dataPath, Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8'));
        execFileSync(process.env.OPENSSL_BIN || 'openssl', ['pkeyutl', '-sign', '-in', dataPath, '-inkey', keyPath, '-rawin', '-digest', 'sm3', '-pkeyopt', `distid:${userId}`, '-out', sigPath], {
            cwd: dir,
            encoding: 'utf8',
            maxBuffer: 20 * 1024 * 1024,
        });
        return encodeSm2JwsSignature(fs.readFileSync(sigPath));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function encodeDerLength(length) {
    if (length < 0x80) {
        return Buffer.from([length]);
    }
    const bytes = [];
    let value = length;
    while (value > 0) {
        bytes.unshift(value & 0xff);
        value >>= 8;
    }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function trimDerInteger(bytes) {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) {
        start++;
    }
    return bytes.subarray(start);
}

function encodeDerInteger(bytes) {
    let value = trimDerInteger(bytes);
    if (value.length === 0) {
        value = Buffer.from([0]);
    }
    if (value[0] & 0x80) {
        value = Buffer.concat([Buffer.from([0]), value]);
    }
    return Buffer.concat([Buffer.from([0x02]), encodeDerLength(value.length), value]);
}

export function normalizeSm2JwsSignature(signature) {
    const sig = Buffer.isBuffer(signature) ? signature : Buffer.from(signature);
    // Profile 约定 JWS 使用固定 64 字节 r||s；不能通过首字节是否为 0x30 判断格式
    if (sig.length === 64) {
        const r = encodeDerInteger(sig.subarray(0, 32));
        const s = encodeDerInteger(sig.subarray(32, 64));
        const body = Buffer.concat([r, s]);
        return Buffer.concat([Buffer.from([0x30]), encodeDerLength(body.length), body]);
    }
    if (sig.length < 8 || sig[0] !== 0x30) {
        throw new Error('Invalid SM2 JWS signature encoding');
    }
    const { length, next } = readDerLength(sig, 1);
    if (next + length !== sig.length) {
        throw new Error('Invalid SM2 DER signature length');
    }
    const r = parseDerInteger(sig, next);
    const s = parseDerInteger(sig, r.next);
    if (s.next !== sig.length || r.bytes.length === 0 || s.bytes.length === 0) {
        throw new Error('Invalid SM2 DER signature structure');
    }
    return sig;
}

export function encodeSm2JwsSignature(signatureDer) {
    if (SM2_JWS_SIGNATURE_ENCODING !== 'r||s') {
        throw new Error(`Unsupported SM2 JWS signature encoding: ${SM2_JWS_SIGNATURE_ENCODING}`);
    }
    return derToRawSm2Signature(signatureDer);
}

export function verifySm2Jws(publicKeyPem, data, signature, userId = SM2_DEFAULT_USER_ID) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'certd-sm2-jws-verify-'));
    try {
        const keyPath = path.join(dir, 'pub.pem');
        const dataPath = path.join(dir, 'data.bin');
        const sigPath = path.join(dir, 'sig.der');
        fs.writeFileSync(keyPath, publicKeyPem);
        fs.writeFileSync(dataPath, Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8'));
        fs.writeFileSync(sigPath, normalizeSm2JwsSignature(signature));
        const output = execFileSync(process.env.OPENSSL_BIN || 'openssl', ['pkeyutl', '-verify', '-in', dataPath, '-inkey', keyPath, '-pubin', '-rawin', '-digest', 'sm3', '-pkeyopt', `distid:${userId}`, '-sigfile', sigPath], {
            cwd: dir,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            maxBuffer: 20 * 1024 * 1024,
        });
        return /Signature Verified Successfully/i.test(output);
    } catch (e) {
        return false;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

export function createSm2Csr(data, keyPem) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'certd-sm2-csr-'));
    try {
        const keyPath = path.join(dir, 'key.pem');
        const csrPath = path.join(dir, 'request.csr');
        fs.writeFileSync(keyPath, keyPem);
        const subject = data.commonName ? `/CN=${String(data.commonName).replace(/([\\/=])/g, '\\$1')}` : '/';
        const args = ['req', '-new', '-key', keyPath, '-sm3', '-subj', subject, '-out', csrPath];
        const altNames = data.altNames || [];
        if (altNames.length > 0) {
            const san = altNames.map((domain) => net.isIP(domain) ? `IP:${domain}` : `DNS:${domain}`).join(',');
            args.push('-addext', `subjectAltName=${san}`);
        }
        execFileSync(process.env.OPENSSL_BIN || 'openssl', args, {
            cwd: dir,
            encoding: 'utf8',
            maxBuffer: 20 * 1024 * 1024,
        });
        return fs.readFileSync(csrPath);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function formatOpenSslTime(date) {
    return new Date(date).toISOString().replace(/[-:T]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

export function createSm2AlpnCertificate(opts) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'certd-sm2-alpn-'));
    try {
        const keyPath = path.join(dir, 'key.pem');
        const certPath = path.join(dir, 'alpn.crt');
        fs.writeFileSync(keyPath, opts.keyPem);
        const sanType = net.isIP(opts.commonName) ? 'IP' : 'DNS';
        const hash = crypto.createHash('sha256').update(String(opts.keyAuthorization)).digest('hex');
        const args = [
            'req', '-new', '-x509', '-key', keyPath, '-sm3',
            '-subj', `/CN=${String(opts.commonName).replace(/([\\/=])/g, '\\$1')}`,
            '-set_serial', `0x${opts.serialNumber}`,
            '-not_before', formatOpenSslTime(opts.notBefore),
            '-not_after', formatOpenSslTime(opts.notAfter),
            '-addext', 'basicConstraints=critical,CA:FALSE',
            '-addext', 'keyUsage=critical,digitalSignature',
            '-addext', `subjectAltName=${sanType}:${opts.commonName}`,
            '-addext', `1.3.6.1.5.5.7.1.31=critical,DER:04:20:${hash}`,
            '-out', certPath,
        ];
        execFileSync(process.env.OPENSSL_BIN || 'openssl', args, {
            cwd: dir,
            encoding: 'utf8',
            maxBuffer: 20 * 1024 * 1024,
        });
        return fs.readFileSync(certPath, 'utf8');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
