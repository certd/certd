import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { AcmeServerService } from "./acme-server-service.js";
import { AcmeAccountEntity, AcmeChallengeEntity, AcmeEabEntity, AcmeOrderEntity, AcmeAuthzEntity } from "../entity/acme-server.js";
import { acmeNonceStore } from "../protocol/acme-nonce.js";
import { createSm2Csr, createSm2Jwk, generateSm2PrivateKey } from "@certd/plugin-lib";
import { createRootCa, signCsr } from "../../local-ca/service/local-ca-crypto.js";
import { signSm2Jws } from "@certd/acme-client";

function createRepo(store: Map<string, any>, manager: any, key = "id") {
  return {
    manager,
    create(data: any) {
      return { ...data };
    },
    async save(entity: any) {
      store.set(String(entity[key]), { ...entity });
      return entity;
    },
    async findOne(opts: any = {}) {
      const where = opts.where || {};
      for (const item of store.values()) {
        if (Object.entries(where).every(([k, v]) => item[k] === v)) {
          return item;
        }
      }
      return null;
    },
    async count() {
      return 0;
    },
    async find(opts: any = {}) {
      const where = opts.where || {};
      return Array.from(store.values()).filter(item => Object.entries(where).every(([k, v]) => item[k] === v));
    },
    async update(where: any, patch: any) {
      let affected = 0;
      for (const [id, item] of store.entries()) {
        if (Object.entries(where).every(([k, v]) => item[k] === v)) {
          store.set(id, { ...item, ...patch });
          affected++;
        }
      }
      return { affected };
    },
  };
}

describe("ACME Server SM2 集成路径", function (this: any) {
  this.timeout(30000);

  it("SM2 账户 JWS + SM2 CSR 完成 finalize、下载与吊销", async function (this: any) {
    const privateKeyPem = await generateSm2PrivateKey();
    const jwk = createSm2Jwk(privateKeyPem);
    const root = await createRootCa({ subject: { CN: "SM2 ACME Root" }, keyType: "sm2", validityYears: 2 });
    const ca: any = {
      id: 1,
      certPem: root.certPem,
      allowedDomains: null,
      acmeConfig: JSON.stringify({ validityDays: 30 }),
    };

    const accounts = new Map<string, any>();
    const orders = new Map<string, any>();
    const authzs = new Map<string, any>();
    const challenges = new Map<string, any>();
    const eabs = new Map<string, any>();
    const manager: any = {
      connection: { options: { type: "sqlite" } },
      async transaction(fn: any) {
        return await fn(manager);
      },
      getRepository(entity: any) {
        if (entity === AcmeAccountEntity) return accountRepo;
        if (entity === AcmeOrderEntity) return orderRepo;
        if (entity === AcmeAuthzEntity) return authzRepo;
        if (entity === AcmeChallengeEntity) return challengeRepo;
        if (entity === AcmeEabEntity) return eabRepo;
        throw new Error("unknown entity");
      },
    };
    const accountRepo = createRepo(accounts, manager);
    const orderRepo = createRepo(orders, manager);
    const authzRepo = createRepo(authzs, manager);
    const challengeRepo = createRepo(challenges, manager);
    const eabRepo = createRepo(eabs, manager);

    const now = Date.now();

    let revoked = false;
    let savedCertificate: any = null;
    const issuedCertificateStore: any = {
      async saveIssuedCertificate(value: any) {
        savedCertificate = { ...value, id: 1, expiresTime: now + 30 * 86400_000 };
        return savedCertificate;
      },
      async findIssuedCertificate(caId: number, serialNumber: string) {
        if (savedCertificate && savedCertificate.caId === caId && savedCertificate.serialNumber === serialNumber) {
          return savedCertificate;
        }
        return null;
      },
      async revokeIssuedCertificate(value: any) {
        revoked = value.serialNumber === savedCertificate.serialNumber;
      },
    };
    const hmacKey = crypto.randomBytes(32).toString("base64url");
    const issuer: any = {
      async getAcmeCa(id: number) {
        assert.equal(id, 1);
        return ca;
      },
      async getCaBaseUrl() {
        return "https://certd.example.com";
      },
      async getAcmeEabProfile() {
        return { id: "eab-1", allowedDomains: null, privileged: false };
      },
      async getAcmeEabSecret() {
        return { id: "eab-1", hmacKey, disabled: false, revoked: false, maxUses: 0, usedCount: 0, expiresTime: null, userId: 1, projectId: null };
      },
      async consumeAcmeEab() {
        return true;
      },
      async getAcmeCaForUpdate() {
        return ca;
      },
      async signCsrForAcme(_caId: number, csrPem: string, validityDays: number) {
        const signed = await signCsr({
          caCertPem: root.certPem,
          caPrivateKeyPem: root.privateKeyPem,
          csrPem,
          validityDays,
        });
        return { fullchainPem: signed.fullchainPem, serialNumber: signed.serialNumber };
      },
      async getCaForAcmeRevocation() {
        return ca;
      },
      async markBaseUrlLocked() {},
      async recordSystemCertRevocation() {
        revoked = true;
      },
    };

    const service: any = new AcmeServerService();
    service.issuer = issuer;
    service.accountRepository = accountRepo;
    service.orderRepository = orderRepo;
    service.authzRepository = authzRepo;
    service.challengeRepository = challengeRepo;
    service.eabRepository = eabRepo;
    service.certificateStore = issuedCertificateStore;

    const makeJws = (url: string, payload: any, opts: { kid?: string; jwk?: any } = {}) => {
      const header: any = {
        alg: "SM2-with-SM3",
        url,
        nonce: acmeNonceStore.create(),
      };
      if (opts.jwk) {
        header.jwk = opts.jwk;
      } else {
        header.kid = opts.kid || "https://certd.example.com/api/acme/1/account/account-1";
      }
      const protectedB64 = Buffer.from(JSON.stringify(header)).toString("base64url");
      const payloadB64 = payload === null ? "" : Buffer.from(JSON.stringify(payload)).toString("base64url");
      const signingInput = Buffer.from(`${protectedB64}.${payloadB64}`);
      const signature = signSm2Jws(privateKeyPem, signingInput);
      return { protected: protectedB64, payload: payloadB64, signature: signature.toString("base64url") };
    };
    const ctxFor = (path: string) => {
      const ctx: any = { path, status: 0, body: null, location: "", set(name: string, value: string) { if (name === "Location") ctx.location = value; } };
      return ctx;
    };

    const accountUrl = "https://certd.example.com/api/acme/1/new-account";
    const accountCtx = ctxFor("/api/acme/1/new-account");
    const eabProtected = Buffer.from(JSON.stringify({ alg: "HS256", kid: "eab-1", url: accountUrl })).toString("base64url");
    const eabPayload = Buffer.from(JSON.stringify(jwk)).toString("base64url");
    const eabSignature = crypto.createHmac("sha256", Buffer.from(hmacKey, "base64url")).update(`${eabProtected}.${eabPayload}`).digest("base64url");
    const eab = { protected: eabProtected, payload: eabPayload, signature: eabSignature };
    await service.newAccount(accountCtx, 1, makeJws(accountUrl, { termsOfServiceAgreed: true, contact: ["mailto:test@example.com"], externalAccountBinding: eab }, { jwk }));
    assert.equal(accountCtx.status, 201);
    const account = [...accounts.values()][0];
    assert.ok(account?.id);
    const kid = `https://certd.example.com/api/acme/1/account/${account.id}`;
    const accountInfoUrl = `https://certd.example.com/api/acme/1/account/${account.id}`;
    const accountInfo = await service.getAccount(ctxFor(`/api/acme/1/account/${account.id}`), 1, makeJws(accountInfoUrl, null, { kid }));
    assert.equal(accountInfo.status, "valid");

    const newOrderUrl = "https://certd.example.com/api/acme/1/new-order";
    const newOrderCtx = ctxFor("/api/acme/1/new-order");
    const createdOrder = await service.newOrder(newOrderCtx, 1, makeJws(newOrderUrl, { identifiers: [{ type: "dns", value: "sm2-acme-test.example" }] }, { kid }));
    assert.equal(createdOrder.status, "pending");
    const order = [...orders.values()][0];
    assert.ok(order?.id);
    const orderInfo = await service.getOrder(ctxFor(`/api/acme/1/order/${order.id}`), 1, order.id, makeJws(`https://certd.example.com/api/acme/1/order/${order.id}`, null, { kid }));
    assert.equal(orderInfo.status, "pending");
    const challenge = [...challenges.values()].find(item => item.type === "http-01");
    assert.ok(challenge);
    const authz = [...authzs.values()][0];
    assert.ok(authz?.id);

    const publicIp = "203.0.114.1";
    const hostsPath = "/etc/hosts";
    const originalHosts = fs.readFileSync(hostsPath, "utf8");
    let ipAdded = false;
    let httpServer: http.Server | null = null;
    let challenged: any;
    try {
      fs.writeFileSync(hostsPath, `${originalHosts}\n${publicIp} sm2-acme-test.example\n`);
      execFileSync("ip", ["addr", "add", `${publicIp}/32`, "dev", "lo"]);
      ipAdded = true;
      httpServer = http.createServer((req, res) => {
        if (req.url === `/.well-known/acme-challenge/${challenge.token}`) {
          res.writeHead(200);
          res.end(challenge.keyAuthorization);
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve, reject) => {
        httpServer!.once("error", reject);
        httpServer!.listen(80, publicIp, resolve);
      });
      const challengeUrl = `https://certd.example.com/api/acme/1/challenge/${challenge.id}`;
      const challengeCtx = ctxFor(`/api/acme/1/challenge/${challenge.id}`);
      challenged = await service.postChallenge(challengeCtx, 1, challenge.id, makeJws(challengeUrl, {}, { kid }));
    } catch (e: any) {
      if (e?.code === "EADDRINUSE") {
        this.skip();
      }
      throw e;
    } finally {
      if (httpServer) {
        await new Promise<void>(resolve => httpServer!.close(() => resolve()));
      }
      if (ipAdded) {
        execFileSync("ip", ["addr", "del", `${publicIp}/32`, "dev", "lo"]);
      }
      fs.writeFileSync(hostsPath, originalHosts);
    }
    assert.equal(challenged.status, "valid");
    assert.equal(orders.get(order.id).status, "ready");
    const authzInfo = await service.getAuthorization(ctxFor(`/api/acme/1/authz/${authz.id}`), 1, authz.id, makeJws(`https://certd.example.com/api/acme/1/authz/${authz.id}`, null, { kid }));
    assert.equal(authzInfo.status, "valid");
    assert.ok(authzInfo.challenges.some((item: any) => item.status === "valid"));

    const csr = await createSm2Csr({ domains: ["sm2-acme-test.example"], commonName: "sm2-acme-test.example" });
    const csrDer = Buffer.from(csr.csrPem.replace(/-----[^-]+-----/g, "").replace(/\s/g, ""), "base64");
    const finalizeUrl = `https://certd.example.com/api/acme/1/finalize/${order.id}`;
    const finalizeCtx = ctxFor(`/api/acme/1/finalize/${order.id}`);
    const finalized = await service.finalizeOrder(finalizeCtx, 1, order.id, makeJws(finalizeUrl, { csr: csrDer.toString("base64url") }, { kid }));
    assert.equal(finalized.status, "valid");
    assert.ok(finalized.certificate);

    const certUrl = `https://certd.example.com/api/acme/1/cert/${order.id}`;
    const certCtx = ctxFor(`/api/acme/1/cert/${order.id}`);
    const certPem = await service.getCertificate(certCtx, 1, order.id, makeJws(certUrl, null, { kid }));
    const leaf = new crypto.X509Certificate(certPem);
    assert.equal(leaf.verify(new crypto.X509Certificate(root.certPem).publicKey), true);
    assert.match(leaf.subjectAltName || "", /sm2-acme-test\.example/);

    const revokeUrl = "https://certd.example.com/api/acme/1/revoke-cert";
    const revokeCtx = ctxFor("/api/acme/1/revoke-cert");
    await service.revokeCertificate(revokeCtx, 1, makeJws(revokeUrl, { certificate: Buffer.from(certPem).toString("base64url") }, { kid }));
    assert.equal(revoked, true);
    assert.equal(revokeCtx.status, 200);
    await assert.rejects(() => service.notImplemented(), /暂不支持/);
  });
});
