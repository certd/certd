import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DataSource } from "typeorm";
import { AcmeAccountEntity, AcmeEabEntity } from "../entity/acme-server.js";
import { AcmeServerService } from "./acme-server-service.js";
import { LocalCaAcmeService } from "../../local-ca/service/local-ca-acme-service.js";
import { acmeNonceStore } from "../protocol/acme-nonce.js";
import { createSm2Jwk, generateSm2PrivateKey } from "@certd/plugin-lib";
import { signSm2Jws } from "@certd/acme-client";

// @ts-ignore
import mysql from "mysql2/promise";
// @ts-ignore
import pg from "pg";

type DbKind = "mysql" | "postgres" | "sqlite";

async function createDataSource(kind: DbKind, dbName: string): Promise<DataSource | null> {
  if (kind === "sqlite") {
    try {
      const ds = new DataSource({
        type: "better-sqlite3",
        database: ":memory:",
        entities: [AcmeEabEntity, AcmeAccountEntity],
        synchronize: true,
      });
      await ds.initialize();
      return ds;
    } catch (e) {
      return null;
    }
  }
  if (kind === "mysql") {
    const host = process.env.GM_TEST_MYSQL_HOST || "127.0.0.1";
    const port = Number(process.env.GM_TEST_MYSQL_PORT || 3306);
    const user = process.env.GM_TEST_MYSQL_USER || "certd_gm_test";
    const password = process.env.GM_TEST_MYSQL_PASSWORD || "certd_gm_test";
    try {
      const admin = await mysql.createConnection({ host, port, user, password });
      await admin.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\``);
      await admin.end();
      const ds = new DataSource({
        type: "mysql",
        host,
        port,
        username: user,
        password,
        database: dbName,
        entities: [AcmeEabEntity, AcmeAccountEntity],
        synchronize: true,
      });
      await ds.initialize();
      return ds;
    } catch (e) {
      return null;
    }
  }
  const host = process.env.GM_TEST_PG_HOST || "127.0.0.1";
  const port = Number(process.env.GM_TEST_PG_PORT || 5432);
  const user = process.env.GM_TEST_PG_USER || "certd_gm_test";
  const password = process.env.GM_TEST_PG_PASSWORD || "certd_gm_test";
  try {
    const admin = new pg.Client({ host, port, user, password, database: "postgres" });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    await admin.query(`CREATE DATABASE "${dbName}"`);
    await admin.end();
    const ds = new DataSource({
      type: "postgres",
      host,
      port,
      username: user,
      password,
      database: dbName,
      entities: [AcmeEabEntity, AcmeAccountEntity],
      synchronize: true,
    });
    await ds.initialize();
    return ds;
  } catch (e) {
    return null;
  }
}

async function dropDatabase(kind: DbKind, ds: DataSource | null, dbName: string) {
  if (!ds) return;
  try {
    if (kind === "sqlite") {
      // in-memory database
    } else if (kind === "mysql") {
      await ds.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
    } else {
      await ds.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`);
      await ds.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    }
  } catch (e) {
    // ignore
  }
  try {
    await ds.destroy();
  } catch (e) {}
}

function newEab(overrides: Partial<AcmeEabEntity> = {}): AcmeEabEntity {
  return Object.assign(new AcmeEabEntity(), {
    id: "eab-1",
    caId: 1,
    grantId: null,
    userId: 0,
    projectId: null,
    name: "test-eab",
    kid: "kid-1",
    hmacKeyEncrypted: "encrypted",
    hmacKeyHash: "hash",
    allowedDomains: null,
    maxUses: 0,
    usedCount: 0,
    expiresTime: null,
    disabled: false,
    revoked: false,
    privileged: false,
    mode: "standard",
    remark: "",
    createTime: new Date(),
    updateTime: new Date(),
    ...overrides,
  });
}

describe("EAB 数据库事务与并发消费", function (this: any) {
  this.timeout(60000);

  for (const kind of ["mysql", "postgres", "sqlite"] as DbKind[]) {
    describe(kind, function (this: any) {
      let ds: DataSource | null = null;
      let dbName: string;

      before(async function (this: any) {
        dbName = `certd_gm_eab_${process.pid}_${Date.now()}`;
        ds = await createDataSource(kind, dbName);
        if (!ds) {
          this.skip();
        }
      });
      after(async () => {
        await dropDatabase(kind, ds, dbName);
      });

      async function resetRepo() {
        const repo = ds!.getRepository(AcmeEabEntity);
        await repo.clear();
        await ds!.getRepository(AcmeAccountEntity).clear();
        return repo;
      }

      it("maxUses=1 并发争抢最后一个额度只成功一次", async () => {
        const repo = await resetRepo();
        await repo.save(newEab({ id: "eab-1", maxUses: 1 }));
        const service = new LocalCaAcmeService();
        (service as any).acmeEabRepository = repo;
        const results = await Promise.all(Array.from({ length: 10 }, () => service.consumeAcmeEab("eab-1")));
        assert.equal(results.filter(Boolean).length, 1);
        assert.equal((await repo.findOne({ where: { id: "eab-1" } }))?.usedCount, 1);
      });

      it("maxUses=N 大量并发不超过 N", async () => {
        const repo = await resetRepo();
        await repo.save(newEab({ id: "eab-n", maxUses: 5 }));
        const service = new LocalCaAcmeService();
        (service as any).acmeEabRepository = repo;
        const results = await Promise.all(Array.from({ length: 25 }, () => service.consumeAcmeEab("eab-n")));
        assert.equal(results.filter(Boolean).length, 5);
        assert.equal((await repo.findOne({ where: { id: "eab-n" } }))?.usedCount, 5);
      });

      it("disabled、revoked、expired 均不能消费", async () => {
        const repo = await resetRepo();
        const service = new LocalCaAcmeService();
        (service as any).acmeEabRepository = repo;
        await repo.save([
          newEab({ id: "disabled", disabled: true }),
          newEab({ id: "revoked", revoked: true }),
          newEab({ id: "expired", expiresTime: Date.now() - 1000 }),
        ]);
        assert.equal(await service.consumeAcmeEab("disabled"), false);
        assert.equal(await service.consumeAcmeEab("revoked"), false);
        assert.equal(await service.consumeAcmeEab("expired"), false);
      });

      it("newAccount 写入失败时 EAB 消费回滚", async () => {
        const repo = await resetRepo();
        const realAccountRepo = ds!.getRepository(AcmeAccountEntity);
        const realManager = ds!.manager;
        const eab = await repo.save(newEab({ id: "eab-rollback", maxUses: 1 }));
        const hmacKey = crypto.randomBytes(32).toString("base64url");
        const localService = new LocalCaAcmeService();
        (localService as any).acmeEabRepository = repo;

        const proxyManager: any = {
          connection: realManager.connection,
          async transaction(fn: any) {
            return await realManager.transaction(async (tx: any) => {
              const proxyTx: any = {
                connection: tx.connection,
                getRepository(entity: any) {
                  if (entity === AcmeAccountEntity) {
                    const real = tx.getRepository(entity);
                    return {
                      async save() {
                        throw new Error("模拟账户写入失败");
                      },
                      create(data: any) {
                        return real.create(data);
                      },
                      findOne(opts: any) {
                        return real.findOne(opts);
                      },
                    };
                  }
                  return tx.getRepository(entity);
                },
              };
              return await fn(proxyTx);
            });
          },
        };
        const accountRepoProxy: any = {
          manager: proxyManager,
          async findOne(opts: any) {
            return await realAccountRepo.findOne(opts);
          },
          create(data: any) {
            return realAccountRepo.create(data);
          },
        };
        const issuer: any = {
          async getAcmeCa() {
            return { id: 1, acmeConfig: null, allowedDomains: null };
          },
          async getCaBaseUrl() {
            return "https://certd.example.com";
          },
          async getAcmeEabSecret() {
            return { id: eab.id, hmacKey, disabled: false, revoked: false, maxUses: 1, usedCount: 0, expiresTime: null, userId: 1 };
          },
          consumeAcmeEab(id: string, manager: any) {
            return localService.consumeAcmeEab(id, manager);
          },
          async markBaseUrlLocked() {},
        };
        const service: any = new AcmeServerService();
        service.issuer = issuer;
        service.accountRepository = accountRepoProxy;
        service.eabRepository = repo;

        const privateKeyPem = await generateSm2PrivateKey();
        const jwk = createSm2Jwk(privateKeyPem);
        const url = "https://certd.example.com/api/acme/1/new-account";
        const eabProtected = Buffer.from(JSON.stringify({ alg: "HS256", kid: "kid-1", url })).toString("base64url");
        const eabPayload = Buffer.from(JSON.stringify(jwk)).toString("base64url");
        const eabSignature = crypto.createHmac("sha256", Buffer.from(hmacKey, "base64url")).update(`${eabProtected}.${eabPayload}`).digest("base64url");
        const header = { alg: "SM2-with-SM3", jwk, url, nonce: acmeNonceStore.create() };
        const protectedB64 = Buffer.from(JSON.stringify(header)).toString("base64url");
        const payloadB64 = Buffer.from(JSON.stringify({ externalAccountBinding: { protected: eabProtected, payload: eabPayload, signature: eabSignature } })).toString("base64url");
        const signature = signSm2Jws(privateKeyPem, Buffer.from(`${protectedB64}.${payloadB64}`));
        const body = { protected: protectedB64, payload: payloadB64, signature: signature.toString("base64url") };
        const ctx: any = { path: "/api/acme/1/new-account", set() {}, status: 0 };

        await assert.rejects(() => service.newAccount(ctx, 1, body), /模拟账户写入失败/);
        assert.equal((await repo.findOne({ where: { id: eab.id } }))?.usedCount, 0);
        assert.equal(await realAccountRepo.count(), 0);
      });
    });
  }
});
