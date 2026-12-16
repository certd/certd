import assert from "node:assert/strict";
import { SysInstallInfo } from "@certd/lib-server";
import { SysPlusController } from "./plus-controller.js";
import { AuditType } from "../../../modules/sys/enterprise/service/audit-constants.js";

describe("SysPlusController 审计日志", () => {
  let controller: SysPlusController;
  let auditLogs: { content?: string }[];
  let installInfo: SysInstallInfo;

  beforeEach(() => {
    controller = new SysPlusController();
    auditLogs = [];
    installInfo = new SysInstallInfo();
    Object.assign(controller, {
      plusService: {
        async active() {},
        async register() {},
        async bindUrl() {},
        async verify() {},
      },
      sysSettingsService: {
        async getSetting() {
          return installInfo;
        },
        async saveSetting() {},
      },
      auditLog(bean: { content?: string }) {
        auditLogs.push(bean);
      },
    });
  });

  it("使用 Plus 许可审计类型", () => {
    assert.equal(controller.getAuditType(), AuditType.plus.value);
  });

  it("激活成功后记录操作", async () => {
    controller.plusService.active = async (code: string, inviteCode?: string) => {
      assert.equal(code, "test-activation-code");
      assert.equal(inviteCode, "test-invite-code");
      assert.deepEqual(auditLogs, []);
    };

    const result = await controller.active({ code: "test-activation-code", inviteCode: "test-invite-code" });

    assert.equal(result.data, true);
    assert.deepEqual(auditLogs, [{ content: "激活了Plus许可" }]);
  });

  it("激活失败时传递异常", async () => {
    controller.plusService.active = async () => {
      throw new Error("激活失败");
    };

    await assert.rejects(controller.active({ code: "invalid" }), /激活失败/);
    assert.deepEqual(auditLogs, []);
  });

  for (const url2 of [undefined, "https://backup.example.com"]) {
    it(`绑定站点成功后记录操作（备用地址为 ${url2}）`, async () => {
      const url = "https://certd.example.com";
      controller.plusService.bindUrl = async (actualUrl: string, actualUrl2?: string) => {
        assert.equal(actualUrl, url);
        assert.equal(actualUrl2, url2);
      };
      controller.sysSettingsService.saveSetting = async () => {
        assert.equal(installInfo.bindUrl, url);
        assert.equal(installInfo.bindUrl2, url2);
        assert.deepEqual(auditLogs, []);
      };

      const result = await controller.bindUrl({ url, url2 });

      assert.equal(result.data, true);
      assert.deepEqual(auditLogs, [{ content: `绑定了站点地址,bindUrl:${url},bindUrl2:${url2}` }]);
    });
  }

  it("保存绑定设置失败时传递异常", async () => {
    controller.sysSettingsService.saveSetting = async () => {
      throw new Error("保存失败");
    };

    await assert.rejects(controller.bindUrl({ url: "https://certd.example.com" }), /保存失败/);
    assert.deepEqual(auditLogs, []);
  });
});
