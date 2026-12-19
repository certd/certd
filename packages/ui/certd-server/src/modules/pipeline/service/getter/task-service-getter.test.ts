import assert from "node:assert/strict";
import { TaskServiceGetter, restrictServiceGetter } from "./task-service-getter.js";

describe("TaskServiceGetter local CA signer boundary", () => {
  function createGetter(appCtx?: any) {
    return new TaskServiceGetter(
      1,
      undefined,
      (appCtx || {
        async getAsync() {
          return {};
        },
      }) as any
    );
  }

  it("非 CertApplyLocalCa 插件不能获取签发能力", async () => {
    const getter = createGetter().forPlugin("CertApply");
    await assert.rejects(() => getter.get("localCaSignerGetter"), /无权获取本地CA签发能力/);
  });

  it("仅服务端白名单插件类型可获取本地CA能力", async () => {
    const localCa = createGetter().forPlugin("CertApplyLocalCa");
    assert.ok(await localCa.get("localCaSignerGetter"));
    assert.ok(await localCa.get("localCaGetter"));

    const acmeAccount = createGetter().forPlugin("acmeAccount");
    assert.ok(await acmeAccount.get("localCaGetter"));
    await assert.rejects(() => acmeAccount.get("localCaSignerGetter"), /无权获取本地CA签发能力/);
  });

  it("插件声明不能提升本地CA能力", async () => {
    const getter = createGetter().forPlugin("CertApply");
    await assert.rejects(() => getter.get("localCaGetter"), /无权获取本地CA读取能力/);
  });

  it("传给插件的外部getter不暴露forPlugin", async () => {
    const getter = createGetter().forPlugin("CertApply");
    const restricted: any = restrictServiceGetter(getter);
    assert.equal(restricted.forPlugin, undefined);
    await assert.rejects(() => restricted.get("localCaSignerGetter"), /无权获取本地CA签发能力/);
  });

  it("仅数据库备份插件可获取当前数据库备份配置", async () => {
    const appCtx = {
      async getAsync(name: string) {
        assert.equal(name, "dbAdapter");
        return {
          getBackupConfig() {
            return { type: "mysql", database: "certd" };
          },
        };
      },
    };
    const backupPlugin = createGetter(appCtx).forPlugin("DBBackupPlugin");
    const config = await backupPlugin.get<any>("dbBackupConfig");
    assert.equal(config.type, "mysql");
    assert.equal(config.database, "certd");

    const otherPlugin = createGetter(appCtx).forPlugin("CertApply");
    await assert.rejects(() => otherPlugin.get("dbBackupConfig"), /无权获取数据库备份配置/);

    const restricted: any = restrictServiceGetter(createGetter(appCtx).forPlugin("DBBackupPlugin"));
    const restrictedConfig = await restricted.get("dbBackupConfig");
    assert.equal(restrictedConfig.database, "certd");

    await assert.rejects(() => backupPlugin.get("dbAdapter"), /not in whitelist/);
  });
});
