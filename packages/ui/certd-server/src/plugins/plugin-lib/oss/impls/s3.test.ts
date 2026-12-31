import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import dayjs from "dayjs";
import S3OssClientImpl from "./s3.js";

describe("S3OssClientImpl.download", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "certd-s3-test-"));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function createClient(body: Readable) {
    const commands: any[] = [];
    const client = Object.create(S3OssClientImpl.prototype) as S3OssClientImpl;
    client.access = {
      bucket: "cert-bucket",
      async importRuntime() {
        return {
          GetObjectCommand: class {
            constructor(public input: any) {}
          },
        };
      },
    } as any;
    client.rootDir = "";
    client.client = {
      async send(command: any) {
        commands.push(command.input);
        return { Body: body };
      },
    };
    client.logger = { info() {} } as any;
    return { client, commands };
  }

  it("等待下载写入完成，对象 key 使用正斜杠", async () => {
    let finished = false;
    const body = Readable.from(
      (async function* () {
        yield "cert-";
        await new Promise(resolve => setTimeout(resolve, 30));
        finished = true;
        yield "content";
      })()
    );
    const { client, commands } = createClient(body);
    client.rootDir = "ssl";
    const localPath = path.join(tempDir, "cert.pem");
    await client.download("example.com/fullchain.pem", localPath);
    assert.equal(finished, true);
    assert.deepEqual(commands, [{ Bucket: "cert-bucket", Key: "ssl/example.com/fullchain.pem" }]);
    assert.equal(await fs.readFile(localPath, "utf8"), "cert-content");
  });

  it("读取流失败时向上传播错误", async () => {
    const error = new Error("S3 下载中断");
    const body = Readable.from(
      (async function* () {
        yield "partial-cert";
        throw error;
      })()
    );
    const { client } = createClient(body);
    await assert.rejects(client.download("cert.pem", path.join(tempDir, "cert.pem")), error);
  });
});

describe("S3OssClientImpl 对象Key一致性", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "certd-s3-key-test-"));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  type SendHandler = (command: any, commandName: string) => Promise<any>;

  function createKeyClient(rootDir: string, sendHandler?: SendHandler) {
    const commands: any[] = [];
    class GetObjectCommand {
      constructor(public input: any) {}
    }
    class ListObjectsCommand {
      constructor(public input: any) {}
    }
    class PutObjectCommand {
      constructor(public input: any) {}
    }
    class DeleteObjectCommand {
      constructor(public input: any) {}
    }
    const client = Object.create(S3OssClientImpl.prototype) as S3OssClientImpl;
    client.access = {
      bucket: "cert-bucket",
      async importRuntime() {
        return { GetObjectCommand, ListObjectsCommand, PutObjectCommand, DeleteObjectCommand };
      },
    } as any;
    client.rootDir = rootDir;
    client.client = {
      async send(command: any) {
        commands.push(command.input);
        let commandName = "Unknown";
        if (command instanceof GetObjectCommand) {
          commandName = "GetObject";
        } else if (command instanceof ListObjectsCommand) {
          commandName = "ListObjects";
        } else if (command instanceof PutObjectCommand) {
          commandName = "PutObject";
        } else if (command instanceof DeleteObjectCommand) {
          commandName = "DeleteObject";
        }
        if (sendHandler) {
          return await sendHandler(command, commandName);
        }
        if (commandName === "GetObject") {
          return { Body: Readable.from(["content"]) };
        }
        if (commandName === "ListObjects") {
          return { Contents: [] };
        }
        return {};
      },
    };
    client.logger = { info() {} } as any;
    return { client, commands };
  }

  it("根目录为 ./、/、http01/ 时，上传、删除、列表和下载使用一致的规范化Key", async () => {
    const filePath = ".well-known/acme-challenge/token";
    const dirPath = ".well-known/acme-challenge/";
    const cases = [
      { rootDir: "./", key: ".well-known/acme-challenge/token", dirKey: ".well-known/acme-challenge/" },
      { rootDir: "/", key: ".well-known/acme-challenge/token", dirKey: ".well-known/acme-challenge/" },
      { rootDir: "http01/", key: "http01/.well-known/acme-challenge/token", dirKey: "http01/.well-known/acme-challenge/" },
      { rootDir: "", key: ".well-known/acme-challenge/token", dirKey: ".well-known/acme-challenge/" },
    ];
    for (const item of cases) {
      const { client, commands } = createKeyClient(item.rootDir);
      await client.upload(filePath, Buffer.from("challenge"));
      await client.remove(filePath);
      await client.listDir(dirPath);
      await client.download(filePath, path.join(tempDir, "challenge.out"));
      assert.deepEqual(commands, [
        { Bucket: "cert-bucket", Key: item.key, Body: Buffer.from("challenge") },
        { Bucket: "cert-bucket", Key: item.key },
        { Bucket: "cert-bucket", Prefix: item.dirKey },
        { Bucket: "cert-bucket", Key: item.key },
      ]);
    }
  });

  it("组件拼接清理边界前导分隔符，保留内部 ./ 与 //", () => {
    const { client } = createKeyClient("");
    assert.equal(client.join("http01", "/cert.pem"), "http01/cert.pem");
    assert.equal(client.join("http01", "//cert.pem"), "http01/cert.pem");
    assert.equal(client.join("http01", "cert//a.pem"), "http01/cert//a.pem");
    assert.equal(client.join("http01/", "./cert.pem"), "http01/cert.pem");
    assert.equal(client.join("http01/", "certs/a/./b.pem"), "http01/certs/a/./b.pem");
    assert.equal(client.join("http01//", "cert.pem"), "http01/cert.pem");
    assert.equal(client.join("http01//", "//cert.pem"), "http01/cert.pem");
    assert.equal(client.join("http01//config", "cert//a.pem"), "http01//config/cert//a.pem");
    assert.equal(client.join("./", "./cert.pem"), "cert.pem");
  });

  it("保留S3对象Key内部的.和重复斜杠，不按文件系统语义折叠", async () => {
    const { client, commands } = createKeyClient("http01/");
    const filePath = "certs//a/./b.pem";
    await client.upload(filePath, Buffer.from("internal-key"));
    const localPath = path.join(tempDir, "internal.pem");
    await client.download(filePath, localPath);
    await client.remove(filePath);
    await client.listDir("certs//a/./");
    assert.deepEqual(commands, [
      { Bucket: "cert-bucket", Key: "http01/certs//a/./b.pem", Body: Buffer.from("internal-key") },
      { Bucket: "cert-bucket", Key: "http01/certs//a/./b.pem" },
      { Bucket: "cert-bucket", Key: "http01/certs//a/./b.pem" },
      { Bucket: "cert-bucket", Prefix: "http01/certs//a/./" },
    ]);
    assert.equal(await fs.readFile(localPath, "utf8"), "content");
  });

  it("拒绝包含..的逃逸路径，且不会向S3发送请求", async () => {
    const cases = [
      { rootDir: "http01/", filePath: "../other/cert.pem" },
      { rootDir: "http01/", filePath: "sub/../../other/cert.pem" },
      { rootDir: "http01/", filePath: "certs/a/../b.pem" },
      { rootDir: "../outside/", filePath: "cert.pem" },
    ];
    for (const item of cases) {
      const { client, commands } = createKeyClient(item.rootDir);
      await assert.rejects(client.upload(item.filePath, Buffer.from("x")), /不允许包含\.\./);
      await assert.rejects(client.download(item.filePath, path.join(tempDir, "out")), /不允许包含\.\./);
      await assert.rejects(client.remove(item.filePath), /不允许包含\.\./);
      await assert.rejects(client.listDir(item.filePath), /不允许包含\.\./);
      assert.deepEqual(commands, []);
    }
  });

  it("下载不自动回退历史前导/对象，避免读取同名独立对象", async () => {
    const { client, commands } = createKeyClient("/", async (command, commandName) => {
      if (commandName === "GetObject" && command.input.Key === "certs/a.pem") {
        const error = new Error("The specified key does not exist.") as any;
        error.name = "NoSuchKey";
        error.$metadata = { httpStatusCode: 404 };
        throw error;
      }
      if (commandName === "GetObject" && command.input.Key === "/certs/a.pem") {
        return { Body: Readable.from(["independent-object"]) };
      }
      return {};
    });
    await assert.rejects(client.download("certs/a.pem", path.join(tempDir, "default-off.pem")));
    assert.deepEqual(commands, [{ Bucket: "cert-bucket", Key: "certs/a.pem" }]);
  });

  it("rootDir为./时使用与历史path.join一致的对象Key", async () => {
    const { client, commands } = createKeyClient("./");
    const localPath = path.join(tempDir, "history-dot.pem");
    await client.download(".well-known/acme-challenge/token", localPath);
    assert.deepEqual(commands, [{ Bucket: "cert-bucket", Key: ".well-known/acme-challenge/token" }]);
    assert.equal(await fs.readFile(localPath, "utf8"), "content");
  });

  it("remove在joinRootDir:false时仍校验Key，不能绕过..路径限制", async () => {
    const { client, commands } = createKeyClient("http01/");
    await assert.rejects(client.remove("../other/cert.pem", { joinRootDir: false }), /不允许包含\.\./);
    await assert.rejects(client.remove("certs/..\\other.pem", { joinRootDir: false }), /不允许包含\.\./);
    assert.deepEqual(commands, []);
    await client.remove("/certs/old.pem", { joinRootDir: false });
    assert.deepEqual(commands, [{ Bucket: "cert-bucket", Key: "/certs/old.pem" }]);
  });

  it("删除只删除目标规范Key，不误删S3中独立的前导/历史对象", async () => {
    const { client, commands } = createKeyClient("/");
    await client.remove("certs/a.pem");
    await client.remove("/certs/a.pem", { joinRootDir: false });
    assert.deepEqual(commands, [
      { Bucket: "cert-bucket", Key: "certs/a.pem" },
      { Bucket: "cert-bucket", Key: "/certs/a.pem" },
    ]);
  });

  it("列出全部分页，兼容以本页最后一个对象作为分页标记", async () => {
    const { client, commands } = createKeyClient("", async command => {
      if (!command.input.Marker) {
        return { IsTruncated: true, Contents: [{ Key: "certs/a.zip", Size: 1 }] };
      }
      return { IsTruncated: false, Contents: [{ Key: "certs/b.zip", Size: 2 }] };
    });
    const files = await client.listDir("certs/");
    assert.deepEqual(files.map(file => file.path), ["certs/a.zip", "certs/b.zip"]);
    assert.deepEqual(commands, [
      { Bucket: "cert-bucket", Prefix: "certs/" },
      { Bucket: "cert-bucket", Prefix: "certs/", Marker: "certs/a.zip" },
    ]);
  });

  it("removeBy按listDir返回的真实Key精确删除，避免二次拼接或误删前导/对象", async () => {
    const oldTime = dayjs().subtract(10, "day").toDate();
    const newTime = dayjs().subtract(1, "day").toDate();
    const { client, commands } = createKeyClient("http01/", async (command, commandName) => {
      if (commandName === "ListObjects") {
        return {
          Contents: [
            { Key: "http01/certs/old.pem", Size: 1, LastModified: oldTime },
            { Key: "http01/certs/new.pem", Size: 1, LastModified: newTime },
          ],
        };
      }
      return {};
    });
    await client.removeBy({ dir: "certs/", beforeDays: 5 });
    assert.deepEqual(commands, [
      { Bucket: "cert-bucket", Prefix: "http01/certs/" },
      { Bucket: "cert-bucket", Key: "http01/certs/old.pem" },
    ]);

    const legacy = createKeyClient("/", async (command, commandName) => {
      if (commandName === "ListObjects") {
        return {
          Contents: [{ Key: "/certs/old.pem", Size: 1, LastModified: oldTime }],
        };
      }
      return {};
    });
    await legacy.client.removeBy({ dir: "", beforeDays: 5 });
    assert.deepEqual(legacy.commands, [
      { Bucket: "cert-bucket", Prefix: "" },
      { Bucket: "cert-bucket", Key: "/certs/old.pem" },
    ]);
  });
});
