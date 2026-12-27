import assert from "node:assert/strict";
import x509 from "@peculiar/x509";
import { createCsr, createPrivateEcdsaKey, createPrivateRsaKey } from "./index.js";

declare const describe: any;
declare const it: any;

function readKeyUsage(csrPem: Buffer) {
    const ext = new x509.Pkcs10CertificateRequest(csrPem.toString()).extensions.find(item => item instanceof x509.KeyUsagesExtension) as x509.KeyUsagesExtension | undefined;
    assert.ok(ext, "CSR 应包含 KeyUsage 扩展");
    return ext.usages;
}

describe("createCsr 按密钥类型请求密钥用途", () => {
    it("EC 密钥只请求 digitalSignature，RSA 密钥请求 digitalSignature 与 keyEncipherment", async () => {
        const [, ecCsr] = await createCsr({ altNames: ["example.com"] }, await createPrivateEcdsaKey("P-384"));
        assert.equal(readKeyUsage(ecCsr), x509.KeyUsageFlags.digitalSignature);

        const [, rsaCsr] = await createCsr({ altNames: ["example.com"] }, await createPrivateRsaKey(2048));
        assert.equal(readKeyUsage(rsaCsr), x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment);
    });
});
