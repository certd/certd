import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getBackupProgramCommit } from "./program-info.js";

describe("database backup program info", () => {
  it("优先从环境变量读取并规范化提交号", () => {
    assert.equal(getBackupProgramCommit({ env: { CERTD_GIT_COMMIT: "ABCDEF1234567890" }, cwd: "/nonexistent" }), "abcdef1234567890");
    assert.equal(getBackupProgramCommit({ env: { GIT_COMMIT: "1234567" }, cwd: "/nonexistent" }), "1234567");
    assert.equal(getBackupProgramCommit({ env: { CERTD_GIT_COMMIT: "not-a-commit" }, cwd: "/nonexistent" }), null);
    assert.equal(getBackupProgramCommit({ env: {}, cwd: "/nonexistent-dir-for-commit-test" }), null);
  });

  it("源码目录中可从.git读取当前HEAD提交号", () => {
    const repoDir = path.resolve(process.cwd(), "../../..");
    const hasGit = fs.existsSync(path.join(repoDir, ".git"));
    if (!hasGit) {
      return;
    }
    const commit = getBackupProgramCommit({ env: {}, cwd: path.resolve(process.cwd(), "src/modules/db/backup") });
    assert.match(String(commit), /^[0-9a-f]{40}$/);
  });
});
