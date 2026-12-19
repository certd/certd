import assert from "node:assert/strict";
import x509 from "@peculiar/x509";
import { createCsr, createPrivateEcdsaKey, createPrivateRsaKey } from "./index.js";

declare const describe: any;
declare const it: any;

function readKeyUsage(csrPem: Buffer) {
    const csr = new x509.Pkcs10CertificateRequest(csrPem.toString());
    const ext = csr.extensions.find(item => item instanceof x509.KeyUsagesExtension) as x509.KeyUsagesExtension | undefined;
    assert.ok(ext, "CSR 应包含 KeyUsage 扩展");
    return ext.usages;
}

describe("createCsr 按密钥类型请求密钥用途", () => {
    it("EC 密钥的 CSR 只请求 digitalSignature，不请求 keyEncipherment", async () => {
        const key = await createPrivateEcdsaKey("P-384");
        const [, csr] = await createCsr({ altNames: ["example.com"] }, key);

        const usages = readKeyUsage(csr);
        assert.equal(usages & x509.KeyUsageFlags.digitalSignature, x509.KeyUsageFlags.digitalSignature);
        assert.equal(usages & x509.KeyUsageFlags.keyEncipherment, 0);
    });

    it("RSA 密钥的 CSR 仍请求 digitalSignature 与 keyEncipherment", async () => {
        const key = await createPrivateRsaKey(2048);
        const [, csr] = await createCsr({ altNames: ["example.com"] }, key);

        const usages = readKeyUsage(csr);
        assert.equal(usages, x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment);
    });
});
