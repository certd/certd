import assert from "node:assert/strict";
import esmock from "esmock";

describe("UploadCertToHostPlugin 多主机部署", function (this: Mocha.Suite) {
  this.timeout(10000);
  async function loadPlugin() {
    const accessCalls: Array<string | number> = [];
    const uploadCalls: any[] = [];
    const execCalls: any[] = [];
    const events: string[] = [];
    const logMessages: string[] = [];

    class MockCertReader {
      constructor(cert: unknown) {
        assert.ok(cert);
      }

      async readCertFile({ handle }: any) {
        await handle({
          tmpCrtPath: "tmp.crt",
          tmpKeyPath: "tmp.key",
          tmpIcPath: "tmp.ic",
          tmpPfxPath: "tmp.pfx",
          tmpDerPath: "tmp.der",
          tmpJksPath: "tmp.jks",
          tmpOnePath: "tmp.one",
          tmpP7bPath: "tmp.p7b",
        });
      }

      getAllDomains() {
        return ["example.com"];
      }

      getCrtDetail() {
        return { expires: new Date("2030-01-01T00:00:00.000Z") };
      }
    }

    class MockSshClient {
      async uploadFiles(options: any) {
        uploadCalls.push(options);
        events.push(`upload:${options.connectConf.id}`);
      }

      async exec(options: any) {
        execCalls.push(options);
        events.push(`exec:${options.connectConf.id}:${options.script[0]}`);
      }
    }

    const loaded = await esmock("./index.js", {
      "@certd/plugin-cert": {
        CertApplyPluginNames: [],
        CertReader: MockCertReader,
      },
      "../../../plugin-lib/ssh/index.js": {
        SshClient: MockSshClient,
      },
    });
    const plugin = new loaded.UploadCertToHostPlugin();
    plugin.logger = {
      info(message: string) {
        logMessages.push(message);
      },
      error() {},
    } as any;
    plugin.getAccess = async (accessId: string | number) => {
      accessCalls.push(accessId);
      return { id: accessId, host: `host-${accessId}`, port: 22 } as any;
    };

    return { plugin, accessCalls, uploadCalls, execCalls, events, logMessages };
  }

  function configurePlugin(plugin: any, accessId: string | number | Array<string | number>) {
    Object.assign(plugin, {
      cert: { crt: "certificate", key: "private-key" },
      accessId,
      crtPath: "/etc/cert.pem",
      keyPath: "/etc/cert.key",
      icPath: "",
      pfxPath: "",
      derPath: "",
      jksPath: "",
      onePath: "",
      p7bPath: "",
      uploadType: "sftp",
      mkdirs: true,
      scriptPre: "prepare",
      script: "reload",
      injectEnv: false,
    });
  }

  it("按顺序在多个主机上执行前置命令、上传和后置命令", async () => {
    const { plugin, accessCalls, uploadCalls, execCalls, events, logMessages } = await loadPlugin();
    configurePlugin(plugin, [101, 202]);

    await plugin.execute();

    assert.deepEqual(accessCalls, [101, 202]);
    assert.deepEqual(events, ["exec:101:prepare", "upload:101", "exec:101:reload", "exec:202:prepare", "upload:202", "exec:202:reload"]);
    assert.deepEqual(
      logMessages.filter(message => message.startsWith("========== 开始执行主机")),
      ["========== 开始执行主机 1/2：host-101:22 ==========", "========== 开始执行主机 2/2：host-202:22 =========="]
    );
    assert.deepEqual(
      execCalls.map(call => ({ id: call.connectConf.id, script: call.script })),
      [
        { id: 101, script: ["prepare"] },
        { id: 101, script: ["reload"] },
        { id: 202, script: ["prepare"] },
        { id: 202, script: ["reload"] },
      ]
    );
    assert.deepEqual(
      uploadCalls.map(call => ({ id: call.connectConf.id, uploadType: call.uploadType })),
      [
        { id: 101, uploadType: "sftp" },
        { id: 202, uploadType: "sftp" },
      ]
    );
  });

  it("兼容旧配置中的单个主机授权 ID", async () => {
    const { plugin, accessCalls, uploadCalls } = await loadPlugin();
    configurePlugin(plugin, 303);

    await plugin.execute();

    assert.deepEqual(accessCalls, [303]);
    assert.equal(uploadCalls.length, 1);
    assert.equal(uploadCalls[0].connectConf.id, 303);
  });
});
