import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PRERESTORE_PASSWORD_FILENAME,
  getPrerestoreBackupPassword,
  readPrerestoreBackupPassword,
  resolvePrerestorePasswordFilePath,
} from "./prerestore-password.js";

describe("prerestore backup password", () => {
  it("生成随机密码并保存为0600文件，后续复用相同密码", async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-prerestore-pw-test-"));
    try {
      const dataDir = path.join(dir, "data");
      assert.equal(await readPrerestoreBackupPassword(dataDir), null);
      const first = await getPrerestoreBackupPassword(dataDir);
      assert.ok(first.length >= 24);
      const second = await getPrerestoreBackupPassword(dataDir);
      assert.equal(second, first);
      const filePath = resolvePrerestorePasswordFilePath(dataDir);
      assert.equal(await fs.promises.readFile(filePath, "utf8"), first);
      const stat = await fs.promises.stat(filePath);
      assert.equal(stat.mode & 0o777, 0o600);
      assert.equal(await readPrerestoreBackupPassword(dataDir), first);
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it("已有密码文件时继续沿用旧密码", async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-backup-prerestore-pw-existing-test-"));
    try {
      const dataDir = path.join(dir, "data");
      await fs.promises.mkdir(dataDir, { recursive: true });
      const existingPassword = "old-persisted-random-password";
      await fs.promises.writeFile(path.join(dataDir, PRERESTORE_PASSWORD_FILENAME), existingPassword, { mode: 0o600 });
      assert.equal(await getPrerestoreBackupPassword(dataDir), existingPassword);
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });
});
