import fs from "fs";
import os from "os";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import crypto from "crypto";
import net from "net";
import { Buffer } from "buffer";

const execFileAsync = promisify(execFile);

export type GmSubject = {
  CN: string;
  O?: string;
  OU?: string;
  C?: string;
  ST?: string;
  L?: string;
};

export const SM2_DEFAULT_USER_ID = "1234567812345678";

export type GmCapabilities = {
  opensslVersion: string;
  sm2: boolean;
  sm3: boolean;
  sm4: boolean;
};

export type GmRootCertificate = {
  certPem: string;
  privateKeyPem: string;
  serialNumber: string;
  notBefore: number;
  notAfter: number;
};

export type GmSignCsrOptions = {
  caCertPem: string;
  caPrivateKeyPem: string;
  csrPem: string;
  serialNumber: string;
  notBefore: number;
  notAfter: number;
  subjectCn?: string;
  domains?: string[];
  usage?: "server" | "client" | "both";
  keyUsage?: string;
  crlDistributionPoint?: string;
};

export type GmSignCsrResult = {
  certPem: string;
  serialNumber: string;
  notBefore: number;
  notAfter: number;
};

export type GmCrlOptions = {
  caCertPem: string;
  caPrivateKeyPem: string;
  entries: Array<{ serialNumber: string; revokeTime?: number; reason?: string }>;
  crlNumber?: number;
  nextUpdateDays?: number;
};

export type GmCrlResult = {
  pem: string;
  der: Buffer;
  thisUpdate: number;
  nextUpdate: number;
};

function opensslBin() {
  return process.env.OPENSSL_BIN || "openssl";
}

async function runOpenSsl(args: string[], cwd?: string) {
  try {
    const result = await execFileAsync(opensslBin(), args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    });
    return result;
  } catch (e: any) {
    const stderr = e?.stderr ? String(e.stderr) : "";
    const stdout = e?.stdout ? String(e.stdout) : "";
    throw new Error(`OpenSSL执行失败: ${args[0]} ${stderr || stdout || e.message}`);
  }
}

async function withTempDir<T>(runner: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "certd-gm-"));
  try {
    return await runner(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function normalizePem(pem: string) {
  return String(pem || "").trim() + "\n";
}

function formatOpenSslDate(timestamp: number) {
  const date = new Date(timestamp);
  return date.toISOString().replace(/[-:T]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function formatIndexDate(timestamp: number) {
  return formatOpenSslDate(timestamp).slice(2);
}

function escapeSubjectValue(value: string) {
  return String(value).replace(/\\/g, "\\\\").replace(/\//g, "\\/").replace(/=/g, "\\=");
}

function buildSubject(subject: GmSubject) {
  const fields: string[] = [];
  for (const key of ["C", "ST", "L", "O", "OU", "CN"] as const) {
    const value = subject[key];
    if (value) {
      fields.push(`/${key}=${escapeSubjectValue(String(value))}`);
    }
  }
  return fields.length > 0 ? fields.join("") : "/";
}

function buildSanValue(domains: string[]) {
  return domains
    .map(domain => {
      if (net.isIP(domain)) {
        return `IP:${domain}`;
      }
      return `DNS:${domain}`;
    })
    .join(",");
}

function writeFile(dir: string, name: string, content: string) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, content, "utf8");
  return filePath;
}

async function generateSm2KeyFile(dir: string, name = "key.pem") {
  const keyPath = path.join(dir, name);
  await runOpenSsl(["genpkey", "-algorithm", "SM2", "-out", keyPath]);
  return keyPath;
}

let gmCapabilityPromise: Promise<GmCapabilities> | undefined;

async function selfTestSm2Sm3(): Promise<boolean> {
  return await withTempDir(async dir => {
    try {
      const keyPath = path.join(dir, "key.pem");
      const pubPath = path.join(dir, "pub.pem");
      const dataPath = path.join(dir, "data.bin");
      const sigPath = path.join(dir, "sig.der");
      fs.writeFileSync(dataPath, Buffer.from("abc", "utf8"));
      await runOpenSsl(["genpkey", "-algorithm", "SM2", "-out", keyPath]);
      await runOpenSsl(["pkey", "-in", keyPath, "-pubout", "-out", pubPath]);
      const digest = await runOpenSsl(["dgst", "-sm3", dataPath]);
      if (!/66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0/i.test(String(digest.stdout || ""))) {
        return false;
      }
      await runOpenSsl(["pkeyutl", "-sign", "-in", dataPath, "-inkey", keyPath, "-rawin", "-digest", "sm3", "-out", sigPath]);
      const verify = await runOpenSsl(["pkeyutl", "-verify", "-in", dataPath, "-inkey", pubPath, "-pubin", "-rawin", "-digest", "sm3", "-sigfile", sigPath]);
      return /Signature Verified Successfully/i.test(String(verify.stdout || verify.stderr || ""));
    } catch (e) {
      return false;
    }
  });
}

async function selfTestSm4(): Promise<boolean> {
  return await withTempDir(async dir => {
    try {
      const inputPath = path.join(dir, "input.bin");
      const encPath = path.join(dir, "enc.bin");
      const decPath = path.join(dir, "dec.bin");
      const key = "000102030405060708090a0b0c0d0e0f";
      const iv = "101112131415161718191a1b1c1d1e1f";
      fs.writeFileSync(inputPath, Buffer.from("certd-sm4-selftest", "utf8"));
      await runOpenSsl(["enc", "-sm4-cbc", "-K", key, "-iv", iv, "-in", inputPath, "-out", encPath]);
      await runOpenSsl(["enc", "-d", "-sm4-cbc", "-K", key, "-iv", iv, "-in", encPath, "-out", decPath]);
      return fs.readFileSync(decPath, "utf8") === "certd-sm4-selftest";
    } catch (e) {
      return false;
    }
  });
}

async function detectGmCapabilities(): Promise<GmCapabilities> {
  const version = await runOpenSsl(["version"]);
  const versionText = String(version.stdout || "").trim();
  const curves = await runOpenSsl(["ecparam", "-list_curves"]);
  const digests = await runOpenSsl(["list", "-digest-algorithms"]);
  const ciphers = await runOpenSsl(["list", "-cipher-algorithms"]);
  const listedSm2 = /\bSM2\b/i.test(curves.stdout || "");
  const listedSm3 = /\bSM3\b/i.test(digests.stdout || "");
  const listedSm4 = /\bSM4\b/i.test(ciphers.stdout || "");
  const sm2 = listedSm2 && listedSm3 ? await selfTestSm2Sm3() : false;
  const sm4 = listedSm4 ? await selfTestSm4() : false;
  return {
    opensslVersion: versionText,
    sm2,
    sm3: sm2,
    sm4,
  };
}

export async function getGmCapabilities(): Promise<GmCapabilities> {
  if (!gmCapabilityPromise) {
    gmCapabilityPromise = detectGmCapabilities();
  }
  return await gmCapabilityPromise;
}

export async function assertGmCapabilities(required: Array<"sm2" | "sm3" | "sm4">): Promise<GmCapabilities> {
  const capabilities = await getGmCapabilities();
  for (const algorithm of required) {
    if (!capabilities[algorithm]) {
      throw new Error(`当前运行环境OpenSSL不支持${algorithm.toUpperCase()}，无法执行国密操作（${capabilities.opensslVersion}）`);
    }
  }
  return capabilities;
}

export async function generateSm2PrivateKey(): Promise<string> {
  await assertGmCapabilities(["sm2"]);
  return await withTempDir(async dir => {
    const keyPath = await generateSm2KeyFile(dir);
    return normalizePem(fs.readFileSync(keyPath, "utf8"));
  });
}

export async function createSm2Csr(opts: { domains: string[]; commonName?: string; privateKeyPem?: string }): Promise<{ csrPem: string; privateKeyPem: string }> {
  await assertGmCapabilities(["sm2", "sm3"]);
  return await withTempDir(async dir => {
    const keyPath = opts.privateKeyPem ? writeFile(dir, "key.pem", opts.privateKeyPem) : await generateSm2KeyFile(dir);
    const csrPath = path.join(dir, "request.csr");
    const subject = opts.commonName ? buildSubject({ CN: opts.commonName }) : "/";
    const args = ["req", "-new", "-key", keyPath, "-sm3", "-subj", subject, "-out", csrPath];
    if (opts.domains.length > 0) {
      args.push("-addext", `subjectAltName=${buildSanValue(opts.domains)}`);
    }
    await runOpenSsl(args);
    return {
      csrPem: normalizePem(fs.readFileSync(csrPath, "utf8")),
      privateKeyPem: normalizePem(fs.readFileSync(keyPath, "utf8")),
    };
  });
}

async function createSm2CertWithCsr(opts: {
  dir: string;
  csrPath: string;
  serialNumber: string;
  notBefore: number;
  notAfter: number;
  subject?: string;
  extContent: string;
  name: string;
  caCertPath?: string;
  caKeyPath?: string;
}) {
  const extPath = writeFile(opts.dir, `${opts.name}.ext`, opts.extContent);
  const certPath = path.join(opts.dir, `${opts.name}.crt`);
  const args = ["x509", "-req", "-in", opts.csrPath, "-sm3", "-set_serial", `0x${opts.serialNumber}`, "-not_before", formatOpenSslDate(opts.notBefore), "-not_after", formatOpenSslDate(opts.notAfter), "-extfile", extPath, "-out", certPath];
  if (opts.subject) {
    args.push("-subj", opts.subject);
  }
  if (opts.caCertPath && opts.caKeyPath) {
    args.push("-CA", opts.caCertPath, "-CAkey", opts.caKeyPath);
  }
  await runOpenSsl(args);
  return normalizePem(fs.readFileSync(certPath, "utf8"));
}

export async function createSm2RootCa(opts: {
  subject: GmSubject;
  serialNumber: string;
  notBefore: number;
  notAfter: number;
  pathLength?: number;
}): Promise<GmRootCertificate> {
  await assertGmCapabilities(["sm2", "sm3"]);
  return await withTempDir(async dir => {
    const keyPath = await generateSm2KeyFile(dir);
    const certPath = path.join(dir, "root.crt");
    const pathLen = opts.pathLength ?? 1;
    const args = [
      "req",
      "-new",
      "-x509",
      "-key",
      keyPath,
      "-sm3",
      "-subj",
      buildSubject(opts.subject),
      "-set_serial",
      `0x${opts.serialNumber}`,
      "-not_before",
      formatOpenSslDate(opts.notBefore),
      "-not_after",
      formatOpenSslDate(opts.notAfter),
      "-addext",
      `basicConstraints=critical,CA:TRUE,pathlen:${pathLen}`,
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign,digitalSignature",
      "-addext",
      "subjectKeyIdentifier=hash",
      "-out",
      certPath,
    ];
    await runOpenSsl(args);
    const certPem = normalizePem(fs.readFileSync(certPath, "utf8"));
    return {
      certPem,
      privateKeyPem: normalizePem(fs.readFileSync(keyPath, "utf8")),
      serialNumber: opts.serialNumber.toUpperCase(),
      notBefore: opts.notBefore,
      notAfter: opts.notAfter,
    };
  });
}

export async function createSm2IntermediateCa(opts: {
  rootCertPem: string;
  rootPrivateKeyPem: string;
  subject: GmSubject;
  serialNumber: string;
  notBefore: number;
  notAfter: number;
  crlDistributionPoint?: string;
}): Promise<GmRootCertificate> {
  await assertGmCapabilities(["sm2", "sm3"]);
  return await withTempDir(async dir => {
    const rootCertPath = writeFile(dir, "root.crt", opts.rootCertPem);
    const rootKeyPath = writeFile(dir, "root.key", opts.rootPrivateKeyPem);
    const keyPath = await generateSm2KeyFile(dir, "intermediate.key");
    const csrPath = path.join(dir, "intermediate.csr");
    await runOpenSsl(["req", "-new", "-key", keyPath, "-sm3", "-subj", buildSubject(opts.subject), "-out", csrPath]);
    const extensions = [
      "basicConstraints=critical,CA:TRUE,pathlen:0",
      "keyUsage=critical,keyCertSign,cRLSign,digitalSignature",
      "subjectKeyIdentifier=hash",
      "authorityKeyIdentifier=keyid,issuer",
    ];
    if (opts.crlDistributionPoint) {
      extensions.push(`crlDistributionPoints=URI:${opts.crlDistributionPoint}`);
    }
    const certPem = await createSm2CertWithCsr({
      dir,
      csrPath,
      serialNumber: opts.serialNumber,
      notBefore: opts.notBefore,
      notAfter: opts.notAfter,
      subject: buildSubject(opts.subject),
      extContent: extensions.join("\n") + "\n",
      name: "intermediate",
      caCertPath: rootCertPath,
      caKeyPath: rootKeyPath,
    });
    return {
      certPem,
      privateKeyPem: normalizePem(fs.readFileSync(keyPath, "utf8")),
      serialNumber: opts.serialNumber.toUpperCase(),
      notBefore: opts.notBefore,
      notAfter: opts.notAfter,
    };
  });
}

export async function verifySm2Csr(csrPem: string): Promise<boolean> {
  return await withTempDir(async dir => {
    const csrPath = writeFile(dir, "request.csr", csrPem);
    try {
      const result = await runOpenSsl(["req", "-in", csrPath, "-noout", "-verify"]);
      return /verify OK/i.test(String(result.stdout || result.stderr || ""));
    } catch (e) {
      return false;
    }
  });
}

export async function signSm2Csr(opts: GmSignCsrOptions): Promise<GmSignCsrResult> {
  await assertGmCapabilities(["sm2", "sm3"]);
  return await withTempDir(async dir => {
    const caCertPath = writeFile(dir, "ca.crt", opts.caCertPem);
    const caKeyPath = writeFile(dir, "ca.key", opts.caPrivateKeyPem);
    const csrPath = writeFile(dir, "request.csr", opts.csrPem);

    const verifyResult = await runOpenSsl(["req", "-in", csrPath, "-noout", "-verify"]);
    if (!/verify OK/i.test(String(verifyResult.stdout || verifyResult.stderr || ""))) {
      throw new Error("CSR签名验证失败");
    }

    const extensions = [
      "basicConstraints=critical,CA:FALSE",
      `keyUsage=critical,${opts.keyUsage || "digitalSignature"}`,
      `extendedKeyUsage=${opts.usage === "client" ? "clientAuth" : opts.usage === "both" ? "serverAuth,clientAuth" : "serverAuth"}`,
      "subjectKeyIdentifier=hash",
      "authorityKeyIdentifier=keyid,issuer",
    ];
    if (opts.domains && opts.domains.length > 0) {
      extensions.push(`subjectAltName=${buildSanValue(opts.domains)}`);
    }
    if (opts.crlDistributionPoint) {
      extensions.push(`crlDistributionPoints=URI:${opts.crlDistributionPoint}`);
    }

    const certPem = await createSm2CertWithCsr({
      dir,
      csrPath,
      serialNumber: opts.serialNumber,
      notBefore: opts.notBefore,
      notAfter: opts.notAfter,
      subject: opts.subjectCn ? buildSubject({ CN: opts.subjectCn }) : "/",
      extContent: extensions.join("\n") + "\n",
      name: "leaf",
      caCertPath,
      caKeyPath,
    });
    return {
      certPem,
      serialNumber: opts.serialNumber.toUpperCase(),
      notBefore: opts.notBefore,
      notAfter: opts.notAfter,
    };
  });
}

function mapOpenSslCrlReason(reason?: string) {
  switch (String(reason || "").toLowerCase()) {
    case "keycompromise":
      return "keyCompromise";
    case "cacompromise":
      return "CACompromise";
    case "affiliationchanged":
      return "affiliationChanged";
    case "superseded":
      return "superseded";
    case "cessationofoperation":
      return "cessationOfOperation";
    case "certificatehold":
      return "certificateHold";
    case "removefromcrl":
      return "removeFromCRL";
    case "privilegewithdrawn":
      return "privilegeWithdrawn";
    case "aacompromise":
      return "AACompromise";
    default:
      return "";
  }
}

export async function createSm2Crl(opts: GmCrlOptions): Promise<GmCrlResult> {
  await assertGmCapabilities(["sm2", "sm3"]);
  return await withTempDir(async dir => {
    writeFile(dir, "ca.crt", opts.caCertPem);
    writeFile(dir, "ca.key", opts.caPrivateKeyPem);
    const newCertsDir = path.join(dir, "newcerts");
    fs.mkdirSync(newCertsDir);
    const thisUpdate = new Date(Date.now() - 5 * 60 * 1000).getTime();
    const nextUpdateDays = Math.max(1, Math.min(365, opts.nextUpdateDays || 7));
    const nextUpdate = thisUpdate + nextUpdateDays * 24 * 3600 * 1000;
    const expiry = formatIndexDate(nextUpdate + 365 * 24 * 3600 * 1000);
    const indexLines = (opts.entries || []).map(entry => {
      const revokeTime = formatIndexDate(entry.revokeTime || Date.now());
      const reason = mapOpenSslCrlReason(entry.reason);
      const revokeField = reason ? `${revokeTime},${reason}` : revokeTime;
      const serial = String(entry.serialNumber || "").replace(/^0x/i, "").toUpperCase();
      return `R\t${expiry}\t${revokeField}\t${serial}\tunknown\t/CN=revoked`;
    });
    writeFile(dir, "index.txt", indexLines.length > 0 ? indexLines.join("\n") + "\n" : "");
    writeFile(dir, "serial", "01\n");
    writeFile(dir, "crlnumber", `${(opts.crlNumber ?? 1).toString(16).toUpperCase().padStart(2, "0")}\n`);
    const config = `
[ ca ]
default_ca = CA_default
[ CA_default ]
dir = ${dir.replace(/\\/g, "/")}
database = $dir/index.txt
new_certs_dir = $dir/newcerts
certificate = $dir/ca.crt
private_key = $dir/ca.key
serial = $dir/serial
crlnumber = $dir/crlnumber
default_days = 365
default_crl_days = ${nextUpdateDays}
default_md = sm3
policy = policy_any
unique_subject = no
[ policy_any ]
commonName = supplied
[ crl_ext ]
authorityKeyIdentifier=keyid:always
`;
    const configPath = writeFile(dir, "openssl.cnf", config);
    const crlPemPath = path.join(dir, "crl.pem");
    const crlDerPath = path.join(dir, "crl.der");
    await runOpenSsl(["ca", "-gencrl", "-config", configPath, "-out", crlPemPath, "-md", "sm3"]);
    await runOpenSsl(["crl", "-in", crlPemPath, "-outform", "DER", "-out", crlDerPath]);
    return {
      pem: normalizePem(fs.readFileSync(crlPemPath, "utf8")),
      der: fs.readFileSync(crlDerPath),
      thisUpdate,
      nextUpdate,
    };
  });
}

export async function detectSm2PrivateKey(privateKeyPem: string): Promise<boolean> {
  return await withTempDir(async dir => {
    const keyPath = writeFile(dir, "key.pem", privateKeyPem);
    const pubPath = path.join(dir, "pub.der");
    await runOpenSsl(["pkey", "-in", keyPath, "-pubout", "-outform", "DER", "-out", pubPath]);
    const der = fs.readFileSync(pubPath);
    // OID 1.2.156.10197.1.301 (sm2) DER 编码
    const sm2Oid = Buffer.from("06082a811ccf5501822d", "hex");
    return der.includes(sm2Oid);
  });
}

export async function parseSm2Csr(csrPem: string): Promise<{ commonName?: string; domains: string[] }> {
  return await withTempDir(async dir => {
    const csrPath = writeFile(dir, "request.csr", csrPem);
    const subjectResult = await runOpenSsl(["req", "-in", csrPath, "-noout", "-subject", "-nameopt", "RFC2253"]);
    const textResult = await runOpenSsl(["req", "-in", csrPath, "-noout", "-text"]);
    const subject = String(subjectResult.stdout || "").trim();
    const cnMatch = subject.match(/(?:^|,)CN=([^,]+)/);
    const commonName = cnMatch ? cnMatch[1].trim() : undefined;
    const text = String(textResult.stdout || "");
    const sanSection = text.match(/X509v3 Subject Alternative Name:\s*\n\s*([^\n]+)/i)?.[1] || "";
    const domains: string[] = [];
    for (const part of sanSection.split(/,\s*/)) {
      const value = part.trim();
      if (value.startsWith("DNS:")) {
        domains.push(value.slice(4));
      } else if (value.startsWith("IP Address:")) {
        domains.push(value.slice("IP Address:".length));
      }
    }
    if (domains.length === 0 && commonName) {
      domains.push(commonName);
    }
    return { commonName, domains };
  });
}

export function getOpeningCertificateInfo(certPem: string) {
  return new crypto.X509Certificate(certPem);
}

export type Sm2Jwk = {
  kty: "EC";
  crv: "sm2p256v1";
  x: string;
  y: string;
};

const SM2_CURVE_ORDER = BigInt("0xFFFFFFFEFFFFFFFFFFFFFFFFFFFFFFFF7203DF6B21C6052B53BBF40939D54123");
const SM2_HALF_ORDER = SM2_CURVE_ORDER / 2n;

export function extractSm2PublicKeyPoint(keyPem: string): { x: Buffer; y: Buffer } {
  const publicKey = crypto.createPublicKey(keyPem);
  const spki = publicKey.export({ type: "spki", format: "der" });
  if (spki.length !== 91 || spki[26] !== 0x04) {
    throw new Error("不是有效的SM2公钥");
  }
  return {
    x: spki.subarray(27, 59),
    y: spki.subarray(59, 91),
  };
}

export function createSm2Jwk(keyPem: string): Sm2Jwk {
  const { x, y } = extractSm2PublicKeyPoint(keyPem);
  return {
    kty: "EC",
    crv: "sm2p256v1",
    x: x.toString("base64url"),
    y: y.toString("base64url"),
  };
}

export function getSm2JwkThumbprint(jwk: Sm2Jwk): string {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return crypto.createHash("sha256").update(canonical).digest("base64url");
}

function readDerLength(buf: Buffer, offset: number): { length: number; next: number } {
  const first = buf[offset];
  if (first === undefined) {
    throw new Error("DER长度缺失");
  }
  if (first < 0x80) {
    return { length: first, next: offset + 1 };
  }
  const count = first & 0x7f;
  if (count === 0 || count > 4) {
    throw new Error("不支持的DER长度编码");
  }
  let length = 0;
  for (let i = 0; i < count; i++) {
    length = (length << 8) | buf[offset + 1 + i];
  }
  return { length, next: offset + 1 + count };
}

function parseDerInteger(buf: Buffer, offset: number): { value: bigint; next: number } {
  if (buf[offset] !== 0x02) {
    throw new Error("SM2签名不是DER整数");
  }
  const { length, next } = readDerLength(buf, offset + 1);
  const bytes = buf.subarray(next, next + length);
  if (bytes.length === 0) {
    throw new Error("SM2签名为空");
  }
  const value = BigInt(`0x${bytes.toString("hex")}`);
  return { value, next: next + length };
}

export function parseSm2Signature(signatureDer: Buffer): { r: bigint; s: bigint; lowS: boolean } {
  if (signatureDer.length < 6 || signatureDer[0] !== 0x30) {
    throw new Error("SM2签名格式无效");
  }
  const { length, next } = readDerLength(signatureDer, 1);
  if (next + length > signatureDer.length) {
    throw new Error("SM2签名长度无效");
  }
  const r = parseDerInteger(signatureDer, next);
  const s = parseDerInteger(signatureDer, r.next);
  if (r.value <= 0n || r.value >= SM2_CURVE_ORDER || s.value <= 0n || s.value >= SM2_CURVE_ORDER) {
    throw new Error("SM2签名r/s超出范围");
  }
  return { r: r.value, s: s.value, lowS: s.value <= SM2_HALF_ORDER };
}

export async function signSm2Data(opts: { privateKeyPem: string; data: Buffer | string; userId?: string }): Promise<Buffer> {
  await assertGmCapabilities(["sm2", "sm3"]);
  const data = Buffer.isBuffer(opts.data) ? opts.data : Buffer.from(opts.data, "utf8");
  const userId = opts.userId || SM2_DEFAULT_USER_ID;
  return await withTempDir(async dir => {
    const keyPath = writeFile(dir, "key.pem", opts.privateKeyPem);
    const dataPath = path.join(dir, "data.bin");
    const sigPath = path.join(dir, "sig.der");
    fs.writeFileSync(dataPath, data);
    // SM2 的 (r, n-s) 不是等价合法签名，低 s 要求必须通过重新采样随机数 k 获得
    for (let attempt = 0; attempt < 32; attempt++) {
      await runOpenSsl(["pkeyutl", "-sign", "-in", dataPath, "-inkey", keyPath, "-rawin", "-digest", "sm3", "-pkeyopt", `distid:${userId}`, "-out", sigPath]);
      const signature = fs.readFileSync(sigPath);
      if (parseSm2Signature(signature).lowS) {
        return signature;
      }
    }
    throw new Error("生成SM2低s签名失败");
  });
}

export async function verifySm2Data(opts: { publicKeyPem: string; data: Buffer | string; signature: Buffer; userId?: string }): Promise<boolean> {
  await assertGmCapabilities(["sm2", "sm3"]);
  const data = Buffer.isBuffer(opts.data) ? opts.data : Buffer.from(opts.data, "utf8");
  const userId = opts.userId || SM2_DEFAULT_USER_ID;
  return await withTempDir(async dir => {
    const keyPath = writeFile(dir, "pub.pem", opts.publicKeyPem);
    const dataPath = path.join(dir, "data.bin");
    const sigPath = path.join(dir, "sig.der");
    fs.writeFileSync(dataPath, data);
    fs.writeFileSync(sigPath, opts.signature);
    try {
      const result = await runOpenSsl(["pkeyutl", "-verify", "-in", dataPath, "-inkey", keyPath, "-pubin", "-rawin", "-digest", "sm3", "-pkeyopt", `distid:${userId}`, "-sigfile", sigPath]);
      return /Signature Verified Successfully/i.test(String(result.stdout || result.stderr || ""));
    } catch (e) {
      return false;
    }
  });
}

export function buildSm2Auth01Message(opts: { challengeUrl: string; token: string; accountThumbprint: string }): Buffer {
  return Buffer.concat([
    Buffer.from("ACME auth-01", "utf8"),
    Buffer.from([0x00]),
    Buffer.from(opts.challengeUrl, "utf8"),
    Buffer.from([0x00]),
    Buffer.from(opts.token, "utf8"),
    Buffer.from([0x00]),
    Buffer.from(opts.accountThumbprint, "utf8"),
  ]);
}

export async function createSm2Auth01Signature(opts: {
  privateKeyPem: string;
  challengeUrl: string;
  token: string;
  accountThumbprint: string;
  userId?: string;
}): Promise<string> {
  const message = buildSm2Auth01Message(opts);
  const signature = await signSm2Data({ privateKeyPem: opts.privateKeyPem, data: message, userId: opts.userId });
  return signature.toString("base64url");
}

export async function sm2Encrypt(opts: { publicKeyPem: string; data: Buffer | string }): Promise<Buffer> {
  await assertGmCapabilities(["sm2", "sm3"]);
  const data = Buffer.isBuffer(opts.data) ? opts.data : Buffer.from(opts.data, "utf8");
  return await withTempDir(async dir => {
    const pubKey = crypto.createPublicKey(opts.publicKeyPem).export({ type: "spki", format: "pem" }).toString();
    const keyPath = writeFile(dir, "pub.pem", pubKey);
    const dataPath = path.join(dir, "data.bin");
    const encPath = path.join(dir, "encrypted.bin");
    fs.writeFileSync(dataPath, data);
    await runOpenSsl(["pkeyutl", "-encrypt", "-in", dataPath, "-inkey", keyPath, "-pubin", "-out", encPath]);
    return fs.readFileSync(encPath);
  });
}

export async function sm2Decrypt(opts: { privateKeyPem: string; encrypted: Buffer }): Promise<Buffer> {
  await assertGmCapabilities(["sm2", "sm3"]);
  return await withTempDir(async dir => {
    const keyPath = writeFile(dir, "key.pem", opts.privateKeyPem);
    const encPath = path.join(dir, "encrypted.bin");
    const decPath = path.join(dir, "decrypted.bin");
    fs.writeFileSync(encPath, opts.encrypted);
    await runOpenSsl(["pkeyutl", "-decrypt", "-in", encPath, "-inkey", keyPath, "-out", decPath]);
    return fs.readFileSync(decPath);
  });
}

export async function getSm2PublicKeyPem(privateKeyPem: string): Promise<string> {
  await assertGmCapabilities(["sm2"]);
  return await withTempDir(async dir => {
    const keyPath = writeFile(dir, "key.pem", privateKeyPem);
    const pubPath = path.join(dir, "pub.pem");
    await runOpenSsl(["pkey", "-in", keyPath, "-pubout", "-out", pubPath]);
    return normalizePem(fs.readFileSync(pubPath, "utf8"));
  });
}
