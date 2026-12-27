import assert from "node:assert/strict";
import { CertRevocationService } from "./cert-revocation-service.js";

function createService() {
  const store: any[] = [];
  const service = new CertRevocationService();
  service.repository = {
    create(data: any) {
      return { ...data };
    },
    createQueryBuilder() {
      let values: any;
      return {
        insert() {
          return this;
        },
        into() {
          return this;
        },
        values(data: any) {
          values = data;
          return this;
        },
        orIgnore() {
          return this;
        },
        async execute() {
          if (!store.some(item => item.caId === values.caId && item.serialNumber === values.serialNumber)) {
            values.id = store.length + 1;
            store.push({ ...values });
          }
          return { identifiers: [] };
        },
      };
    },
    async findOne({ where }: any) {
      return store.find(item => item.caId === where.caId && item.serialNumber === where.serialNumber) || null;
    },
    async update(where: any, set: any) {
      const item = store.find(row => row.id === where.id);
      if (!item) {
        return { affected: 0 };
      }
      Object.assign(item, set);
      return { affected: 1 };
    },
    async find({ where }: any) {
      return store.filter(item => item.caId === where.caId);
    },
  } as any;
  return { service, store };
}

describe("CertRevocationService", () => {
  it("按CA和序列号规范化去重，重复吊销返回已有记录", async () => {
    const { service, store } = createService();
    const first = await service.record({
      caId: 2,
      userId: 1,
      certInfoId: 10,
      serialNumber: "ab:cd:ef",
      reason: "unspecified",
      expiresTime: Date.now() + 86400000,
    });
    const second = await service.record({
      caId: 2,
      userId: 1,
      certInfoId: 10,
      serialNumber: "abcdef",
      reason: "keyCompromise",
    });

    assert.equal(store.length, 1);
    assert.equal(first.id, second.id);
    assert.equal(second.reason, "unspecified");
    assert.equal(await service.findBySerial(2, "ABCDEF"), first);
    assert.equal(await service.findBySerial(3, "ABCDEF"), null);
  });

  it("可信证书NotAfter可修正已有吊销记录有效期并保留原始吊销时间", async () => {
    const { service, store } = createService();
    const originalRevokedTime = 1000;
    const first = await service.record({
      caId: 2,
      userId: 1,
      serialNumber: "AB01",
      revokedTime: originalRevokedTime,
      expiresTime: 1001,
      reason: "unspecified",
    });
    const trustedExpiresTime = Date.now() + 86400000;
    const corrected = await service.record({
      caId: 2,
      userId: 1,
      serialNumber: "AB01",
      reason: "keyCompromise",
      expiresTime: trustedExpiresTime,
      allowExpiresTimeCorrection: true,
    });
    assert.equal(store.length, 1);
    assert.equal(corrected.id, first.id);
    assert.equal(corrected.expiresTime, trustedExpiresTime);
    assert.equal(corrected.revokedTime, originalRevokedTime);
    assert.equal(corrected.reason, "unspecified");
  });

  it("未授权修正或undefined有效期不得改变已有吊销记录", async () => {
    const { service, store } = createService();
    const originalExpiresTime = Date.now() + 86400000;
    await service.record({ caId: 2, userId: 1, serialNumber: "AB02", expiresTime: originalExpiresTime });
    await service.record({ caId: 2, userId: 1, serialNumber: "AB02", expiresTime: Date.now() + 172800000 });
    assert.equal(store[0].expiresTime, originalExpiresTime, "普通重复吊销不得修改有效期");
    await service.record({ caId: 2, userId: 1, serialNumber: "AB02", expiresTime: undefined, allowExpiresTimeCorrection: true });
    assert.equal(store[0].expiresTime, originalExpiresTime, "undefined不得清空有效期");
    await service.record({ caId: 2, userId: 1, serialNumber: "AB02", expiresTime: Number.NaN, allowExpiresTimeCorrection: true });
    assert.equal(store[0].expiresTime, originalExpiresTime, "非法有效期不得覆盖");
  });

  it("删除证书记录后仍可按CA查询吊销记录", async () => {
    const { service, store } = createService();
    await service.record({ caId: 2, userId: 1, certInfoId: 10, serialNumber: "AA01" });
    store.splice(0, 1);

    await service.record({ caId: 2, userId: 1, certInfoId: 11, serialNumber: "AA02" });
    const list = await service.listByCa(2);

    assert.equal(list.length, 1);
    assert.equal(list[0].serialNumber, "AA02");
    assert.equal(list[0].certInfoId, 11);
  });
});
describe("CertRevocationService.revokeCertInfo", () => {
  function createService() {
    const service = new CertRevocationService();
    return service;
  }
  it("事务内写吊销记录、更新证书状态并失效CRL", async () => {
    const service = createService();
    let recorded: any = null;
    let updated: any = null;
    service.record = async (req: any) => { recorded = req; return req; };
    service.localCaRepository = { async findOne() { return { id: 3 }; } } as any;
    const certRepo = {
      async findOne() { return { id: 1, status: "inactive" }; },
      async update(where: any, set: any) { updated = { where, set }; return {} as any; },
    };
    service.certInfoRepository = {
      ...certRepo,
      manager: { async transaction(fn: any) { return await fn({ getRepository: (entity: any) => (entity?.name === "LocalCaEntity" ? { createQueryBuilder() { return { update() { return this; }, set() { return this; }, where() { return this; }, async execute() { return { affected: 1 }; } }; } } : certRepo) }); } },
    } as any;
    const t = await service.revokeCertInfo({ certInfoId: 1, caId: 3, userId: 2, serialNumber: "abc123" });
    assert.ok(t > 0);
    assert.equal(recorded.caId, 3);
    assert.equal(updated.set.status, "revoked");
  });
  it("CA不存在时拒绝", async () => {
    const service = createService();
    service.localCaRepository = { async findOne() { return null; } } as any;
    service.certInfoRepository = { async findOne() { return { id: 1 }; } } as any;
    await assert.rejects(() => service.revokeCertInfo({ certInfoId: 1, caId: 99, userId: 2, serialNumber: "abc" }), /本地CA不存在/);
  });
  it("证书归属不匹配时拒绝", async () => {
    const service = createService();
    service.localCaRepository = { async findOne() { return { id: 3 }; } } as any;
    let where: any = null;
    service.certInfoRepository = { async findOne(args: any) { where = args.where; return null; } } as any;
    await assert.rejects(() => service.revokeCertInfo({ certInfoId: 1, caId: 3, userId: 2, serialNumber: "abc123" }), /不匹配/);
    assert.deepEqual(where, { id: 1, userId: 2, localCaId: 3, serialNumber: "ABC123" });
  });
});
