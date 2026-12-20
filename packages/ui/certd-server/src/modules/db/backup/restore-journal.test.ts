import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearRestoreJournal,
  createRestoreJournal,
  readRestoreJournal,
  recoverInterruptedRestoreJournal,
  updateRestoreJournalState,
  writeRestoreJournal,
} from "./restore-journal.js";

const logger = { info() {}, warn() {}, error() {} } as any;

async function makeTempDataDir() {
  return await fs.promises.mkdtemp(path.join(os.tmpdir(), "db-restore-journal-test-"));
}

describe("数据库恢复持久化日志与崩溃恢复", () => {
  it("数据库写入前中断的PREPARING日志会清理临时上传目录并清除日志", async () => {
    const dataDir = await makeTempDataDir();
    try {
      const tempRoot = await fs.promises.mkdtemp(path.join(dataDir, ".upload-restore-"));
      await fs.promises.mkdir(path.join(tempRoot, "upload"), { recursive: true });
      await fs.promises.writeFile(path.join(tempRoot, "upload", "staged.txt"), "staged");
      const targetRoot = path.join(dataDir, "upload-restore");
      await fs.promises.mkdir(targetRoot, { recursive: true });
      await fs.promises.writeFile(path.join(targetRoot, "new.txt"), "new");
      const journal = createRestoreJournal({ dataDir, dbType: "mysql", overwriteUploads: true, uploadMode: "overwrite" });
      journal.uploadTempRoot = tempRoot;
      journal.uploadStagingDir = path.join(tempRoot, "upload");
      journal.uploadTargetRoot = targetRoot;
      await writeRestoreJournal(dataDir, journal);

      const result = await recoverInterruptedRestoreJournal(dataDir, logger);
      assert.equal(result.recovered, true);
      assert.equal(result.critical, false);
      assert.equal(await readRestoreJournal(dataDir), null);
      assert.equal(fs.existsSync(tempRoot), false);
      assert.equal(fs.existsSync(targetRoot), false);
    } finally {
      await fs.promises.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("数据库写入阶段中断的PREPARING日志进入保护状态并保留恢复材料", async () => {
    const dataDir = await makeTempDataDir();
    try {
      const tempRoot = await fs.promises.mkdtemp(path.join(dataDir, ".upload-restore-"));
      await fs.promises.mkdir(path.join(tempRoot, "upload"), { recursive: true });
      await fs.promises.writeFile(path.join(tempRoot, "upload", "staged.txt"), "staged");
      const journal = createRestoreJournal({ dataDir, dbType: "postgres", overwriteUploads: true, uploadMode: "overwrite" });
      journal.uploadTempRoot = tempRoot;
      journal.uploadStagingDir = path.join(tempRoot, "upload");
      journal.dbRestoreStarted = true;
      await writeRestoreJournal(dataDir, journal);

      const result = await recoverInterruptedRestoreJournal(dataDir, logger);
      assert.equal(result.recovered, true);
      assert.equal(result.critical, true);
      assert.match(result.reason || "", /数据库写入阶段/);
      assert.equal(fs.existsSync(tempRoot), true, "严重故障时不得删除恢复材料");
      const persisted = await readRestoreJournal(dataDir);
      assert.equal(persisted?.state, "CRITICAL");
      const second = await recoverInterruptedRestoreJournal(dataDir, logger);
      assert.equal(second.critical, true);
    } finally {
      await fs.promises.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("DB_RESTORED中断后完成覆盖上传目录交换并保留新目录", async () => {
    const dataDir = await makeTempDataDir();
    try {
      const uploadDir = path.join(dataDir, "upload");
      await fs.promises.mkdir(uploadDir, { recursive: true });
      await fs.promises.writeFile(path.join(uploadDir, "old.txt"), "old");
      const tempRoot = await fs.promises.mkdtemp(path.join(dataDir, ".upload-restore-"));
      const stagingDir = path.join(tempRoot, "upload");
      const backupDir = path.join(tempRoot, "upload-original");
      await fs.promises.mkdir(stagingDir, { recursive: true });
      await fs.promises.writeFile(path.join(stagingDir, "new.txt"), "new");
      // 模拟崩溃在原目录已移走、新目录尚未发布到 upload 之间
      await fs.promises.rename(uploadDir, backupDir);
      const journal = createRestoreJournal({ dataDir, dbType: "sqlite", overwriteUploads: true, uploadMode: "overwrite" });
      journal.uploadTempRoot = tempRoot;
      journal.uploadStagingDir = stagingDir;
      journal.uploadBackupDir = backupDir;
      journal.uploadDir = uploadDir;
      journal.dbRestoreStarted = true;
      await updateRestoreJournalState(dataDir, journal, "DB_RESTORED");

      const result = await recoverInterruptedRestoreJournal(dataDir, logger);
      assert.equal(result.critical, false);
      assert.equal(await readRestoreJournal(dataDir), null);
      assert.equal(await fs.promises.readFile(path.join(uploadDir, "new.txt"), "utf8"), "new");
      assert.equal(fs.existsSync(tempRoot), false);
    } finally {
      await fs.promises.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("DB_RESTORED中断时新上传目录已发布则保留新目录并清理旧目录材料", async () => {
    const dataDir = await makeTempDataDir();
    try {
      const uploadDir = path.join(dataDir, "upload");
      await fs.promises.mkdir(uploadDir, { recursive: true });
      await fs.promises.writeFile(path.join(uploadDir, "new.txt"), "new");
      const tempRoot = await fs.promises.mkdtemp(path.join(dataDir, ".upload-restore-"));
      const backupDir = path.join(tempRoot, "upload-original");
      await fs.promises.mkdir(backupDir, { recursive: true });
      await fs.promises.writeFile(path.join(backupDir, "old.txt"), "old");
      const journal = createRestoreJournal({ dataDir, dbType: "mysql", overwriteUploads: true, uploadMode: "overwrite" });
      journal.uploadTempRoot = tempRoot;
      journal.uploadStagingDir = path.join(tempRoot, "upload");
      journal.uploadBackupDir = backupDir;
      journal.uploadDir = uploadDir;
      journal.dbRestoreStarted = true;
      await updateRestoreJournalState(dataDir, journal, "DB_RESTORED");

      const result = await recoverInterruptedRestoreJournal(dataDir, logger);
      assert.equal(result.critical, false);
      assert.equal(await fs.promises.readFile(path.join(uploadDir, "new.txt"), "utf8"), "new");
      assert.equal(fs.existsSync(tempRoot), false);
    } finally {
      await fs.promises.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("COMPLETED日志清理临时目录并清除，CRITICAL日志持续保持保护状态", async () => {
    const dataDir = await makeTempDataDir();
    try {
      const tempRoot = await fs.promises.mkdtemp(path.join(dataDir, ".upload-restore-"));
      const journal = createRestoreJournal({ dataDir, dbType: "sqlite", overwriteUploads: true, uploadMode: "overwrite" });
      journal.uploadTempRoot = tempRoot;
      journal.dbRestoreStarted = true;
      await updateRestoreJournalState(dataDir, journal, "COMPLETED");
      const completed = await recoverInterruptedRestoreJournal(dataDir, logger);
      assert.equal(completed.critical, false);
      assert.equal(fs.existsSync(tempRoot), false);
      assert.equal(await readRestoreJournal(dataDir), null);

      const criticalJournal = createRestoreJournal({ dataDir, dbType: "mysql", overwriteUploads: false, uploadMode: "none" });
      criticalJournal.lastError = "上传目录回滚失败";
      await writeRestoreJournal(dataDir, criticalJournal);
      await updateRestoreJournalState(dataDir, criticalJournal, "CRITICAL");
      const critical = await recoverInterruptedRestoreJournal(dataDir, logger);
      assert.equal(critical.critical, true);
      assert.match(critical.reason || "", /上传目录回滚失败/);
      await clearRestoreJournal(dataDir);
    } finally {
      await fs.promises.rm(dataDir, { recursive: true, force: true });
    }
  });
});
