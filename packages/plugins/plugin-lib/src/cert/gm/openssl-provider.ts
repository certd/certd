import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import crypto from "node:crypto";
import net from "node:net";

const execFileAsync = promisify(execFile);

export type GmSubject = {
  CN: string;
  O?: string;
  OU?: string;
  C?: string;
  ST?: string;
  L?: string;
};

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
  entries: Array<{ serialNumber: string; revokeTime?: number }>;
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

export async function getGmCapabilities(): Promise<GmCapabilities> {
  const version = await runOpenSsl(["version"]);
  const versionText = String(version.stdout || "").trim();
  const curves = await runOpenSsl(["ecparam", "-list_curves"]);
  const digests = await runOpenSsl(["list", "-digest-algorithms"]);
  const ciphers = await runOpenSsl(["list", "-cipher-algorithms"]);
  return {
    opensslVersion: versionText,
    sm2: /\bSM2\b/i.test(curves.stdout || ""),
    sm3: /\bSM3\b/i.test(digests.stdout || ""),
    sm4: /\bSM4\b/i.test(ciphers.stdout || ""),
  };
}

export async function generateSm2PrivateKey(): Promise<string> {
  return await withTempDir(async dir => {
    const keyPath = await generateSm2KeyFile(dir);
    return normalizePem(fs.readFileSync(keyPath, "utf8"));
  });
}

export async function createSm2Csr(opts: { domains: string[]; commonName?: string; privateKeyPem?: string }): Promise<{ csrPem: string; privateKeyPem: string }> {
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
      "keyUsage=critical,digitalSignature",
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

export async function createSm2Crl(opts: GmCrlOptions): Promise<GmCrlResult> {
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
      const serial = String(entry.serialNumber || "").replace(/^0x/i, "").toUpperCase();
      return `R\t${expiry}\t${revokeTime}\t${serial}\tunknown\t/CN=revoked`;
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
