import assert from "assert";
import dnsSdk from "node:dns";
import { getDnsPersistIssuer, setWalkFromAuthoritative } from "@certd/acme-client";
import { buildDnsPersistRecordValue, DnsPersistRecordService } from "./dns-persist-record-service.js";

describe("DnsPersistRecordService", () => {
  it("gets issuer from the ACME directory URL", () => {
    assert.equal(getDnsPersistIssuer("https://dv.acme-v02.api.pki.goog/directory"), "pki.goog");
    assert.equal(getDnsPersistIssuer("https://acme-v02.api.letsencrypt.org/directory"), "letsencrypt.org");
    assert.equal(getDnsPersistIssuer("https://acme.example.co.uk/directory"), "example.co.uk");
    assert.equal(getDnsPersistIssuer(), "letsencrypt.org");
    assert.throws(() => getDnsPersistIssuer("not a url"), /Directory URL无效/);
    assert.throws(() => getDnsPersistIssuer("https://localhost/directory"), /可注册主域名/);
  });
  it("builds dns-persist-01 record value", () => {
    const value = buildDnsPersistRecordValue({
      accountUri: "https://example.com/acct/1",
      wildcard: true,
      persistUntil: 1893456000,
    });

    assert.equal(value, "letsencrypt.org; accounturi=https://example.com/acct/1; policy=wildcard; persistUntil=1893456000");
  });

  it("uses the registrable domain from the ACME directory URL", async () => {
    const service = new DnsPersistRecordService();
    (service as any).accessService = {
      async getAccessById() {
        return {
          account: JSON.stringify({
            accountKey: "private-key",
            accountUri: "https://pki.goog/acct/12345678",
            caType: "custom",
            directoryUrl: "https://dv.acme-v02.api.pki.goog/directory",
          }),
        };
      },
    };

    const buildRequest = {
      domain: "example.com",
      caType: "custom",
      acmeAccountAccessId: 12,
      userId: 1,
    };
    const acmeAccount = await service.getAcmeAccount(buildRequest);

    assert.equal(acmeAccount.account.issuer, "pki.goog");

    const record = await service.buildRecordByAcmeAccount(buildRequest);

    assert.equal(record.recordValue, "pki.goog; accounturi=https://pki.goog/acct/12345678; policy=wildcard");
  });

  it("builds validation host from wildcard domain", async () => {
    const service = new DnsPersistRecordService();

    const record = await service.buildRecord({
      domain: "*.example.com",
      accountUri: "https://example.com/acct/1",
      wildcard: true,
    });

    assert.equal(record.hostRecord, "_validation-persist");
  });

  it("builds relative validation host from subdomain", async () => {
    const service = new DnsPersistRecordService();

    const record = await service.buildRecord({
      domain: "aaa.handfree.work",
      accountUri: "https://example.com/acct/1",
    });

    assert.equal(record.hostRecord, "_validation-persist.aaa");
    assert.equal(record.mainDomain, "handfree.work");
    assert.equal(record.recordValue, "letsencrypt.org; accounturi=https://example.com/acct/1; policy=wildcard");
  });

  it("builds dns-persist record from acme account access", async () => {
    const service = new DnsPersistRecordService();
    (service as any).accessService = {
      async getAccessById(id: number, checkUser: boolean, userId?: number) {
        assert.equal(id, 12);
        assert.equal(checkUser, true);
        assert.equal(userId, 1);
        return {
          account: JSON.stringify({
            accountKey: "private-key",
            accountUri: "https://example.com/acct/1",
            caType: "zerossl",
          }),
        };
      },
    };

    const record = await service.buildRecordByAcmeAccount({
      domain: "*.example.com",
      caType: "zerossl",
      acmeAccountAccessId: 12,
      userId: 1,
      projectId: 2,
    });

    assert.equal(record.domain, "example.com");
    assert.equal(record.caType, "zerossl");
    assert.equal(record.acmeAccountAccessId, 12);
    assert.equal(record.accountUri, "https://example.com/acct/1");
    assert.equal(record.hostRecord, "_validation-persist");
    assert.equal(record.mainDomain, "example.com");
    assert.equal(record.recordValue, "example.com; accounturi=https://example.com/acct/1; policy=wildcard");
    assert.equal(record.policy, "wildcard");
    assert.equal(record.status, "pending");
  });

  it("rejects mismatched ca type", async () => {
    const service = new DnsPersistRecordService();
    (service as any).accessService = {
      async getAccessById() {
        return {
          account: JSON.stringify({
            accountKey: "private-key",
            accountUri: "https://example.com/acct/1",
            caType: "google",
          }),
        };
      },
    };

    await assert.rejects(
      () =>
        service.buildRecordByAcmeAccount({
          domain: "example.com",
          caType: "zerossl",
          acmeAccountAccessId: 12,
          userId: 1,
        }),
      /颁发机构不匹配/
    );
  });

  it("returns full local record after add and triggers auto create hook", async () => {
    const service = new DnsPersistRecordService();
    let saved: any = null;
    let autoCreateId: number | null = null;
    (service as any).repository = {
      async save(param: any) {
        param.id = 77;
        saved = { ...param };
      },
      async findOne() {
        return saved;
      },
    };
    (service as any).accessService = {
      async getAccessById() {
        return {
          account: JSON.stringify({
            accountKey: "private-key",
            accountUri: "https://example.com/acct/1",
            caType: "letsencrypt",
          }),
        };
      },
    };
    (service as any).tryAutoCreateDnsTxt = async (id: number) => {
      autoCreateId = id;
    };

    const record: any = await service.add({
      domain: "example.com",
      mainDomain: "example.com",
      caType: "letsencrypt",
      acmeAccountAccessId: 1,
      userId: 1,
      projectId: 2,
    });

    assert.equal(autoCreateId, 77);
    assert.equal(record.id, 77);
    assert.equal(record.hostRecord, "_validation-persist");
    assert.equal(record.mainDomain, "example.com");
    assert.equal(record.recordValue, "example.com; accounturi=https://example.com/acct/1; policy=wildcard");
    assert.equal(record.status, "pending");
  });

  it("reuses existing record for the same domain and acme account", async () => {
    const service = new DnsPersistRecordService();
    let saveCount = 0;
    const exists = {
      id: 88,
      domain: "example.com",
      mainDomain: "example.com",
      caType: "letsencrypt",
      acmeAccountAccessId: 1,
      userId: 1,
      projectId: 2,
      hostRecord: "_validation-persist",
      recordValue: "letsencrypt.org; accounturi=https://example.com/acct/1; policy=wildcard",
      policy: "wildcard",
      status: "valid",
    };
    (service as any).repository = {
      async save() {
        saveCount++;
      },
      async findOne(options: any) {
        return options.where.domain === "example.com" && options.where.acmeAccountAccessId === 1 ? exists : null;
      },
    };
    (service as any).accessService = {
      async getAccessById() {
        return {
          account: JSON.stringify({
            accountKey: "private-key",
            accountUri: "https://example.com/acct/1",
            caType: "letsencrypt",
          }),
        };
      },
    };

    const record: any = await service.add({
      domain: "example.com",
      mainDomain: "example.com",
      caType: "letsencrypt",
      acmeAccountAccessId: 1,
      userId: 1,
      projectId: 2,
    });

    assert.equal(saveCount, 0);
    assert.equal(record.id, 88);
    assert.equal(record.status, "valid");
  });

  it("upgrades existing non-wildcard record to wildcard and pending", async () => {
    const service = new DnsPersistRecordService();
    let saved: any = {
      id: 89,
      domain: "example.com",
      mainDomain: "example.com",
      caType: "letsencrypt",
      acmeAccountAccessId: 1,
      userId: 1,
      projectId: 2,
      hostRecord: "_validation-persist",
      recordValue: "letsencrypt.org; accounturi=https://example.com/acct/1",
      policy: null,
      status: "valid",
      recordRes: JSON.stringify({ old: true }),
    };
    (service as any).repository = {
      async save(param: any) {
        saved = { ...saved, ...param };
      },
      async findOne(options: any) {
        if (options.where.id === 89) {
          return saved;
        }
        return options.where.domain === "example.com" && options.where.acmeAccountAccessId === 1 ? saved : null;
      },
    };
    (service as any).accessService = {
      async getAccessById() {
        return {
          account: JSON.stringify({
            accountKey: "private-key",
            accountUri: "https://example.com/acct/1",
            caType: "letsencrypt",
          }),
        };
      },
    };

    const record: any = await service.add({
      domain: "example.com",
      caType: "letsencrypt",
      acmeAccountAccessId: 1,
      userId: 1,
      projectId: 2,
    });

    assert.equal(record.id, 89);
    assert.equal(record.policy, "wildcard");
    assert.equal(record.status, "pending");
    assert.equal(record.mainDomain, "example.com");
    assert.equal(record.recordValue, "example.com; accounturi=https://example.com/acct/1; policy=wildcard");
    assert.equal(record.recordRes, null);
  });

  it("returns manual cleanup hint when deleting record", async () => {
    const service = new DnsPersistRecordService();
    let deletedIds: any = null;
    (service as any).repository = {
      async findOne(options: any) {
        return options.where.id === 90
          ? {
              id: 90,
              domain: "example.com",
              mainDomain: "example.com",
              hostRecord: "_validation-persist",
              recordValue: "letsencrypt.org; accounturi=https://example.com/acct/1; policy=wildcard",
              recordRes: null,
            }
          : null;
      },
      async delete(ids: any) {
        deletedIds = ids;
      },
    };

    await service.delete([90]);

    assert.deepEqual(deletedIds.id._value, [90]);
    assert.match(service.lastDeleteMessage, /请到域名供应商删除TXT记录/);
    assert.match(service.lastDeleteMessage, /_validation-persist/);
  });

  it("triggers dns-persist verification asynchronously", async () => {
    const service = new DnsPersistRecordService();
    const savedStatuses: string[] = [];
    let saved: any = {
      id: 91,
      domain: "example.com",
      mainDomain: "example.com",
      hostRecord: "_validation-persist",
      recordValue: "letsencrypt.org; accounturi=https://example.com/acct/1; policy=wildcard",
      status: "pending",
    };
    (service as any).repository = {
      async findOne(options: any) {
        return options.where.id === 91 ? saved : null;
      },
      async save(param: any) {
        saved = { ...saved, ...param };
        savedStatuses.push(saved.status);
      },
    };
    (service as any).checkRecord = async () => ({ recordName: "_validation-persist.example.com", coversSubdomains: true, rejectReasons: [] });

    const triggered = await service.triggerVerify(91);

    assert.equal(triggered, true);
    assert.equal(saved.status, "validating");

    await new Promise(resolve => setTimeout(resolve, 10));

    assert.deepEqual(savedStatuses, ["validating", "valid"]);
    assert.equal(saved.status, "valid");
  });

  describe("getByDomain parent record reuse", () => {
    const parentRecord = {
      id: 1,
      domain: "example.com",
      mainDomain: "example.com",
      caType: "google",
      acmeAccountAccessId: 12,
      userId: 1,
      hostRecord: "_validation-persist",
      recordValue: "pki.goog; accounturi=https://pki.goog/acct/1; policy=wildcard",
      policy: "wildcard",
      status: "valid",
      disabled: false,
    };

    function createService(records: any[]) {
      const service = new DnsPersistRecordService();
      const added: string[] = [];
      const matches = (record: any, where: any) => {
        return Object.entries(where).every(([key, value]: [string, any]) => {
          const inValues = value?._value;
          return Array.isArray(inValues) ? inValues.includes(record[key]) : record[key] === value;
        });
      };
      (service as any).repository = {
        async findOne(options: any) {
          return records.find(record => matches(record, options.where)) || null;
        },
        async find(options: any) {
          return records.filter(record => matches(record, options.where));
        },
      };
      (service as any).getAcmeAccount = async () => {
        return { accessId: 12, caType: "google", account: { accountUri: "https://pki.goog/acct/1", issuer: "pki.goog" } };
      };
      (service as any).add = async (param: any) => {
        added.push(param.domain);
        return { ...param, id: 99, status: "pending" };
      };
      (service as any).tryAutoCreateDnsTxt = async () => {};
      return { service, added };
    }

    const request = { acmeAccountAccessId: 12, userId: 1, createOnNotFound: true };

    it("reuses the valid parent record for subdomains and deeper wildcards", async () => {
      for (const domain of ["www.example.com", "a.b.example.com", "*.b.example.com"]) {
        const { service, added } = createService([parentRecord]);
        const record = await service.getByDomain({ ...request, domain });
        assert.equal(record.id, 1);
        assert.deepEqual(added, []);
      }
    });

    it("prefers the nearest valid parent record", async () => {
      const nearest = { ...parentRecord, id: 2, domain: "b.example.com", hostRecord: "_validation-persist.b" };
      const { service } = createService([parentRecord, nearest]);
      const record = await service.getByDomain({ ...request, domain: "a.b.example.com" });
      assert.equal(record.id, 2);
    });

    it("prefers a valid parent over an unverified same-level record", async () => {
      const pending = { ...parentRecord, id: 3, domain: "www.example.com", status: "pending" };
      const { service } = createService([parentRecord, pending]);
      const record = await service.getByDomain({ ...request, domain: "www.example.com" });
      assert.equal(record.id, 1);
    });

    it("accepts a verified non-wildcard record only when no wildcard certificate is requested", async () => {
      const fqdnOnly = { ...parentRecord, id: 4, domain: "www.example.com", policy: null };
      const { service } = createService([fqdnOnly]);
      let upgraded = false;
      (service as any).upgradeToWildcardRecord = async () => {
        upgraded = true;
      };
      (service as any).buildRecordByAcmeAccount = async () => ({});

      const record = await service.getByDomain({ ...request, domain: "www.example.com", wildcard: false });
      assert.equal(record.id, 4);
      assert.equal(upgraded, false);

      await service.getByDomain({ ...request, domain: "www.example.com", wildcard: true });
      assert.equal(upgraded, true);
    });

    it("creates a same-level record when no parent record is usable", async () => {
      const unusable = [{ status: "pending" }, { policy: null }, { disabled: true }, { acmeAccountAccessId: 13 }, { userId: 2 }];
      for (const override of unusable) {
        const { service, added } = createService([{ ...parentRecord, ...override }]);
        const record = await service.getByDomain({ ...request, domain: "www.example.com" });
        assert.equal(record.id, 99);
        assert.deepEqual(added, ["www.example.com"]);
      }
    });
  });

  it("verifies user-created TXT by scope and saves the observed policy", async () => {
    const dns: any = dnsSdk.promises;
    const originResolveTxt = dns.resolveTxt;
    const originResolveCname = dns.resolveCname;
    let txt = "";
    dns.resolveTxt = async (name: string) => (name === "_validation-persist.example.com" ? [[txt]] : []);
    dns.resolveCname = async () => [];
    setWalkFromAuthoritative(false);

    let saved: any = {
      id: 92,
      domain: "example.com",
      mainDomain: "example.com",
      hostRecord: "_validation-persist",
      recordValue: "pki.goog; accounturi=https://pki.goog/acct/1; policy=wildcard",
      policy: "wildcard",
      status: "pending",
    };
    const service = new DnsPersistRecordService();
    (service as any).repository = {
      async findOne() {
        return saved;
      },
      async save(param: any) {
        saved = { ...saved, ...param };
      },
    };

    try {
      txt = "pki.goog;AccountURI=https://pki.goog/acct/1";
      assert.equal(await service.verify(92, true), false);
      assert.equal(saved.status, "failed");

      assert.equal(await service.verify(92), true);
      assert.equal(saved.status, "valid");
      assert.equal(saved.policy, null);

      txt = "pki.goog; policy=wildcard; accounturi=https://pki.goog/acct/1";
      assert.equal(await service.verify(92, true), true);
      assert.equal(saved.policy, "wildcard");
    } finally {
      setWalkFromAuthoritative(true);
      dns.resolveTxt = originResolveTxt;
      dns.resolveCname = originResolveCname;
    }
  });
});
