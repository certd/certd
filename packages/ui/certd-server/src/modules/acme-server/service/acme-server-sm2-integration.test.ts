import assert from "node:assert/strict";
import crypto from "node:crypto";
import dgram from "node:dgram";
import { AcmeServerService } from "./acme-server-service.js";
import { AcmeAccountEntity, AcmeChallengeEntity, AcmeEabEntity, AcmeOrderEntity, AcmeAuthzEntity } from "../entity/acme-server.js";
import { acmeNonceStore } from "../protocol/acme-nonce.js";
import { createSm2Auth01Signature, createSm2Csr, createSm2Jwk, generateSm2PrivateKey } from "@certd/plugin-lib";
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

function readDnsName(buf: Buffer, offset: number): { name: string; next: number } {
  const labels: string[] = [];
  let pos = offset;
  while (pos < buf.length) {
    const len = buf[pos++];
    if (len === 0) {
      break;
    }
    labels.push(buf.subarray(pos, pos + len).toString("utf8"));
    pos += len;
  }
  return { name: labels.join("."), next: pos };
}

async function startTxtDnsServer(records: Map<string, string[]>) {
  const server = dgram.createSocket("udp4");
  server.on("message", (msg, rinfo) => {
    try {
      const id = msg.readUInt16BE(0);
      const { name, next } = readDnsName(msg, 12);
      const qtype = msg.readUInt16BE(next);
      const qEnd = next + 4;
      const question = msg.subarray(12, qEnd);
      const values = qtype === 16 ? records.get(name.toLowerCase()) || [] : [];
      const answers: Buffer[] = [];
      for (const value of values) {
        const data = Buffer.from(value, "utf8");
        const rdata = Buffer.concat([Buffer.from([data.length]), data]);
        const answer = Buffer.alloc(12);
        answer.writeUInt16BE(0xc00c, 0);
        answer.writeUInt16BE(16, 2);
        answer.writeUInt16BE(1, 4);
        answer.writeUInt32BE(60, 6);
        answer.writeUInt16BE(rdata.length, 10);
        answers.push(answer, rdata);
      }
      const header = Buffer.alloc(12);
      header.writeUInt16BE(id, 0);
      header.writeUInt16BE(0x8180, 2);
      header.writeUInt16BE(1, 4);
      header.writeUInt16BE(values.length, 6);
      server.send(Buffer.concat([header, question, ...answers]), rinfo.port, rinfo.address);
    } catch (e) {
      // ignore malformed test query
    }
  });
  await new Promise<void>(resolve => server.bind(0, "127.0.0.1", resolve));
  const address = server.address();
  return { server, port: address.port };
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
      async signCsrForAcme(_caId: number, csrPem: string, validityDays: number, _manager?: any, keyUsage?: string) {
        const signed = await signCsr({
          caCertPem: root.certPem,
          caPrivateKeyPem: root.privateKeyPem,
          csrPem,
          validityDays,
          keyUsage,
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

    const authKeyPrivatePem = await generateSm2PrivateKey();
    const authKey = createSm2Jwk(authKeyPrivatePem);
    const newOrderUrl = "https://certd.example.com/api/acme/1/new-order";
    const newOrderCtx = ctxFor("/api/acme/1/new-order");
    const createdOrder = await service.newOrder(newOrderCtx, 1, makeJws(newOrderUrl, { identifiers: [{ type: "dns", value: "sm2-acme-test.example" }], authKey }, { kid }));
    assert.equal(createdOrder.status, "pending");
    const order = [...orders.values()][0];
    assert.ok(order?.id);
    const orderInfo = await service.getOrder(ctxFor(`/api/acme/1/order/${order.id}`), 1, order.id, makeJws(`https://certd.example.com/api/acme/1/order/${order.id}`, null, { kid }));
    assert.equal(orderInfo.status, "pending");
    const challenge = [...challenges.values()].find(item => item.type === "dns-01");
    assert.ok(challenge);
    const auth01Challenge = [...challenges.values()].find(item => item.type === "auth-01");
    assert.ok(auth01Challenge);
    const authz = authzs.get(challenge.authzId);
    assert.ok(authz?.id);

    const expectedTxt = crypto.createHash("sha256").update(challenge.keyAuthorization).digest("base64url");
    const records = new Map<string, string[]>([["_acme-challenge.sm2-acme-test.example", [expectedTxt]]]);
    const dnsServer = await startTxtDnsServer(records);
    ca.dnsServer = `127.0.0.1:${dnsServer.port}`;
    let challenged: any;
    try {
      const challengeUrl = `https://certd.example.com/api/acme/1/challenge/${challenge.id}`;
      const challengeCtx = ctxFor(`/api/acme/1/challenge/${challenge.id}`);
      challenged = await service.postChallenge(challengeCtx, 1, challenge.id, makeJws(challengeUrl, {}, { kid }));
    } finally {
      await new Promise<void>(resolve => dnsServer.server.close(() => resolve()));
    }
    assert.equal(challenged.status, "valid");
    assert.equal(orders.get(order.id).status, "pending");
    const authzInfo = await service.getAuthorization(ctxFor(`/api/acme/1/authz/${authz.id}`), 1, authz.id, makeJws(`https://certd.example.com/api/acme/1/authz/${authz.id}`, null, { kid }));
    assert.equal(authzInfo.status, "valid");
    assert.ok(authzInfo.challenges.some((item: any) => item.status === "valid"));

    const auth01ChallengeUrl = `https://certd.example.com/api/acme/1/challenge/${auth01Challenge.id}`;
    const authSignature = await createSm2Auth01Signature({
      privateKeyPem: authKeyPrivatePem,
      challengeUrl: auth01ChallengeUrl,
      token: auth01Challenge.token,
      accountThumbprint: account.thumbprint,
    });
    const auth01Ctx = ctxFor(`/api/acme/1/challenge/${auth01Challenge.id}`);
    const auth01Result = await service.postChallenge(auth01Ctx, 1, auth01Challenge.id, makeJws(auth01ChallengeUrl, { authSignature }, { kid }));
    assert.equal(auth01Result.status, "valid");
    assert.equal(orders.get(order.id).status, "ready");

    const csr = await createSm2Csr({ domains: ["sm2-acme-test.example"], commonName: "sm2-acme-test.example", privateKeyPem: authKeyPrivatePem });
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

    const encOrderUrl = "https://certd.example.com/api/acme/1/new-order";
    await service.newOrder(ctxFor("/api/acme/1/new-order"), 1, makeJws(encOrderUrl, { identifiers: [{ type: "dns", value: "sm2-acme-test.example" }], authKey, includeEnvelope: true }, { kid }));
    const encOrderRecord = [...orders.values()].find(item => item.id !== order.id);
    assert.ok(encOrderRecord);
    const encChallenges = [...challenges.values()].filter(item => item.orderId === encOrderRecord.id);
    const encDns = encChallenges.find(item => item.type === "dns-01");
    const encAuth01 = encChallenges.find(item => item.type === "auth-01");
    assert.ok(encDns && encAuth01);
    const encExpectedTxt = crypto.createHash("sha256").update(encDns.keyAuthorization).digest("base64url");
    const encRecords = new Map<string, string[]>([["_acme-challenge.sm2-acme-test.example", [encExpectedTxt]]]);
    const encDnsServer = await startTxtDnsServer(encRecords);
    ca.dnsServer = `127.0.0.1:${encDnsServer.port}`;
    try {
      const encDnsUrl = `https://certd.example.com/api/acme/1/challenge/${encDns.id}`;
      const dnsResult = await service.postChallenge(ctxFor(`/api/acme/1/challenge/${encDns.id}`), 1, encDns.id, makeJws(encDnsUrl, {}, { kid }));
      assert.equal(dnsResult.status, "valid");
    } finally {
      await new Promise<void>(resolve => encDnsServer.server.close(() => resolve()));
    }
    const encAuth01Url = `https://certd.example.com/api/acme/1/challenge/${encAuth01.id}`;
    const encAuthSignature = await createSm2Auth01Signature({
      privateKeyPem: authKeyPrivatePem,
      challengeUrl: encAuth01Url,
      token: encAuth01.token,
      accountThumbprint: account.thumbprint,
    });
    const encAuthResult = await service.postChallenge(ctxFor(`/api/acme/1/challenge/${encAuth01.id}`), 1, encAuth01.id, makeJws(encAuth01Url, { authSignature: encAuthSignature }, { kid }));
    assert.equal(encAuthResult.status, "valid");
    const encFinalizeUrl = `https://certd.example.com/api/acme/1/finalize/${encOrderRecord.id}`;
    const encFinalized = await service.finalizeOrder(ctxFor(`/api/acme/1/finalize/${encOrderRecord.id}`), 1, encOrderRecord.id, makeJws(encFinalizeUrl, {}, { kid }));
    assert.equal(encFinalized.status, "valid");
    assert.ok(encFinalized.envelope);
    const encCertUrl = `https://certd.example.com/api/acme/1/cert/${encOrderRecord.id}`;
    const encCertPem = await service.getCertificate(ctxFor(`/api/acme/1/cert/${encOrderRecord.id}`), 1, encOrderRecord.id, makeJws(encCertUrl, null, { kid }));
    const encCert = new crypto.X509Certificate(encCertPem);
    assert.equal(encCert.verify(new crypto.X509Certificate(root.certPem).publicKey), true);
    const { getX509Summary } = await import("../../local-ca/service/local-ca-crypto.js");
    const encSummary = getX509Summary(encCertPem);
    assert.ok(encSummary.keyUsage.includes("keyEncipherment"));
    assert.ok(encSummary.keyUsage.includes("keyAgreement"));
    const { LocalSm2KmcProvider } = await import("@certd/plugin-lib");
    const kmc = new LocalSm2KmcProvider();
    const encPrivateKey = await kmc.openEnvelope({ privateKeyPem: authKeyPrivatePem, envelope: JSON.parse(encFinalized.envelope) });
    assert.equal(encCert.checkPrivateKey(crypto.createPrivateKey(encPrivateKey)), true);
    await assert.rejects(() => service.notImplemented(), /暂不支持/);
  });
});
