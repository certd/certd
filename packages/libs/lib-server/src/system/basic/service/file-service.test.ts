/// <reference types="mocha" />
/// <reference types="node" />

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cache } from "@certd/basic";
import { FileService } from "./file-service.js";

function createUploadFile(key: string) {
  const filePath = path.resolve("./data/upload", `.${key}`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "test");
  return filePath;
}

describe("FileService.getFile", () => {
  let cwd: string;
  let oldCwd: string;

  beforeEach(() => {
    oldCwd = process.cwd();
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "certd-file-service-"));
    process.chdir(cwd);
  });

  afterEach(() => {
    process.chdir(oldCwd);
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("allows admin to read another user's private file", () => {
    const service = new FileService();
    const userIdMd5 = Buffer.from(Buffer.from("2").toString("base64")).toString("hex");
    const key = `/private/${userIdMd5}/2026_05_25/qr.png`;
    const expectedPath = createUploadFile(key);

    const filePath = service.getFile(key, 1, true);

    assert.equal(filePath, expectedPath);
  });
});

describe("FileService.saveFile", () => {
  let tmpDir: string;
  let cwd: string;
  let oldCwd: string;
  const cacheKey = "tmpfile_key_file-service-test";

  beforeEach(() => {
    oldCwd = process.cwd();
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "certd-file-service-save-"));
    process.chdir(cwd);
    tmpDir = path.join(os.tmpdir(), "certd-upload-files", path.basename(cwd));
    fs.mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    cache.delete(cacheKey);
    process.chdir(oldCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("rejects a caller-supplied server filesystem path", async () => {
    await assert.rejects(() => new FileService().saveFile(1, path.join(os.tmpdir(), "server-secret.txt"), "public"), /参数错误/);
  });

  it("rejects a cached upload path outside the upload temporary directory", async () => {
    const outsidePath = path.join(os.tmpdir(), `certd-outside-${Date.now()}.txt`);
    fs.writeFileSync(outsidePath, "outside");
    cache.set(cacheKey, { filename: "outside.txt", tmpFilePath: outsidePath });

    try {
      await assert.rejects(() => new FileService().saveFile(1, cacheKey, "public"), /参数错误/);
      assert.equal(fs.existsSync(outsidePath), true);
    } finally {
      fs.rmSync(outsidePath, { force: true });
    }
  });

  it("accepts an uploaded file inside the configured temporary directory", async () => {
    const sourcePath = path.join(tmpDir, "uploaded.txt");
    fs.writeFileSync(sourcePath, "uploaded");
    cache.set(cacheKey, { filename: "../../escape.txt", tmpFilePath: sourcePath });

    const key = await new FileService().saveFile(1, cacheKey, "public");
    const savedPath = path.resolve("./data/upload", `.${key}`);

    assert.match(key, /_escape\.txt$/);
    assert.equal(fs.readFileSync(savedPath, "utf8"), "uploaded");
    assert.equal(fs.existsSync(sourcePath), false);
    assert.equal(cache.get(cacheKey), undefined);
  });
});
