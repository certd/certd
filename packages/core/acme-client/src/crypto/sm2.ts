// @ts-nocheck
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';

const SM2_CURVE_OID = Buffer.from('06082a811ccf5501822d', 'hex');
const SM2_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a811ccf5501822d03420004', 'hex');

export function isSm2Key(keyPem) {
    const publicKey = crypto.createPublicKey(keyPem);
    if (publicKey.asymmetricKeyDetails?.namedCurve?.toUpperCase() === 'SM2') {
        return true;
    }
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    return spki.includes(SM2_CURVE_OID);
}

export function createSm2Jwk(keyPem) {
    const publicKey = crypto.createPublicKey(keyPem);
    const spki = publicKey.export({ type: 'spki', format: 'der' });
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

export function signSm2Jws(privateKeyPem, data) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'certd-sm2-jws-'));
    try {
        const keyPath = path.join(dir, 'key.pem');
        const dataPath = path.join(dir, 'data.bin');
        const sigPath = path.join(dir, 'sig.der');
        fs.writeFileSync(keyPath, privateKeyPem);
        fs.writeFileSync(dataPath, Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8'));
        execFileSync(process.env.OPENSSL_BIN || 'openssl', ['pkeyutl', '-sign', '-in', dataPath, '-inkey', keyPath, '-rawin', '-digest', 'sm3', '-out', sigPath], {
            cwd: dir,
            encoding: 'utf8',
            maxBuffer: 20 * 1024 * 1024,
        });
        return fs.readFileSync(sigPath);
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

function encodeDerInteger(bytes) {
    let value = bytes[0] & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes;
    return Buffer.concat([Buffer.from([0x02]), encodeDerLength(value.length), value]);
}

export function normalizeSm2JwsSignature(signature) {
    const sig = Buffer.isBuffer(signature) ? signature : Buffer.from(signature);
    if (sig.length === 64 && sig[0] !== 0x30) {
        const r = encodeDerInteger(sig.subarray(0, 32));
        const s = encodeDerInteger(sig.subarray(32, 64));
        const body = Buffer.concat([r, s]);
        return Buffer.concat([Buffer.from([0x30]), encodeDerLength(body.length), body]);
    }
    return sig;
}

export function verifySm2Jws(publicKeyPem, data, signature) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'certd-sm2-jws-verify-'));
    try {
        const keyPath = path.join(dir, 'pub.pem');
        const dataPath = path.join(dir, 'data.bin');
        const sigPath = path.join(dir, 'sig.der');
        fs.writeFileSync(keyPath, publicKeyPem);
        fs.writeFileSync(dataPath, Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8'));
        fs.writeFileSync(sigPath, normalizeSm2JwsSignature(signature));
        const output = execFileSync(process.env.OPENSSL_BIN || 'openssl', ['pkeyutl', '-verify', '-in', dataPath, '-inkey', keyPath, '-pubin', '-rawin', '-digest', 'sm3', '-sigfile', sigPath], {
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
