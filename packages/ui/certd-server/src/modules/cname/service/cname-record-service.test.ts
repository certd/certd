import assert from "node:assert/strict";
import esmock from "esmock";

let cnameRecords: string[] = [];
let authoritativeTxtRecords: string[][] = [];
let walkedTxtRecord = "";
const dnsResolver = {
  async resolveCname() {
    return cnameRecords;
  },
  async resolveTxt() {
    return authoritativeTxtRecords;
  },
};
const { CnameRecordService } = await esmock("./cname-record-service.js", {
  "@certd/acme-client": {
    createChallengeFn: () => ({
      async walkTxtRecord(recordName: string) {
        walkedTxtRecord = recordName;
        return ["certd-cname-verify-93"];
      },
    }),
    getAuthoritativeDnsResolver: async () => dnsResolver,
  },
  "@certd/basic": {
    logger: {
      info() {},
      error() {},
    },
  },
});

function createService(records: string[]) {
  cnameRecords = records;
  authoritativeTxtRecords = [];
  walkedTxtRecord = "";
  return new CnameRecordService();
}

describe("CNAME challenge record checks", () => {
  it("accepts an authoritative CNAME with the source zone appended", async () => {
    const service = createService(["tiqu-jp.5d94fd57a0-1-ijitbd.cname.certd.com.cn.tiqu.jp."]);

    await assert.doesNotReject(() => service.checkRepeatAcmeChallengeRecords("_acme-challenge.tiqu.jp", "tiqu-jp.5d94fd57a0-1-ijitbd.cname.certd.com.cn", "tiqu.jp"));
  });

  it("accepts the configured CNAME with case and trailing-dot differences", async () => {
    const service = createService(["TIQU-JP.5D94FD57A0-1-IJITBD.CNAME.CERTD.COM.CN."]);

    await assert.doesNotReject(() => service.checkRepeatAcmeChallengeRecords("_acme-challenge.tiqu.jp", "tiqu-jp.5d94fd57a0-1-ijitbd.cname.certd.com.cn", "tiqu.jp"));
  });

  it("follows TXT records from the configured target", async () => {
    const targetCnameDomain = "tiqu-jp.5d94fd57a0-1-ijitbd.cname.certd.com.cn";
    const service = createService([`${targetCnameDomain}.tiqu.jp.`]);
    authoritativeTxtRecords = [["certd-cname-verify-93"]];

    await service.checkRepeatAcmeChallengeRecords("_acme-challenge.tiqu.jp", targetCnameDomain, "tiqu.jp");

    assert.equal(walkedTxtRecord, targetCnameDomain);
  });

  it("still rejects CNAME records that do not match the configured target", async () => {
    const service = createService(["unexpected.example.net."]);

    await assert.rejects(() => service.checkRepeatAcmeChallengeRecords("_acme-challenge.tiqu.jp", "tiqu-jp.5d94fd57a0-1-ijitbd.cname.certd.com.cn", "tiqu.jp"), /存在多个CNAME记录，请删除多余的CNAME记录/);
  });
});
