import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let cachedCertdVersion: string | undefined;

const COMMIT_ENV_KEYS = ["CERTD_GIT_COMMIT", "GIT_COMMIT", "BUILD_COMMIT", "SOURCE_COMMIT"];

function normalizeCommit(value: unknown): string | null {
  const text = String(value || "").trim();
  if (!text) {
    return null;
  }
  const match = text.match(/^[0-9a-f]{7,64}$/i);
  if (!match) {
    return null;
  }
  return match[0].toLowerCase();
}

function findGitRoot(startDir: string): string | null {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, ".git"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return null;
}

/**
 * 获取当前备份程序（Certd）代码提交号：
 * 优先读取构建/运行环境变量，其次在源码部署目录中通过 git 读取 HEAD。
 */
export function getBackupProgramCommit(opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): string | null {
  const env = opts.env || process.env;
  for (const key of COMMIT_ENV_KEYS) {
    const commit = normalizeCommit(env[key]);
    if (commit) {
      return commit;
    }
  }
  const gitRoot = findGitRoot(opts.cwd || process.cwd());
  if (!gitRoot) {
    return null;
  }
  try {
    const result = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: gitRoot,
      encoding: "utf8",
      timeout: 2000,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (result.status !== 0) {
      return null;
    }
    return normalizeCommit(result.stdout);
  } catch (e) {
    return null;
  }
}

export function getCertdVersion() {
  if (cachedCertdVersion !== undefined) {
    return cachedCertdVersion;
  }
  try {
    cachedCertdVersion = String(require("../../../../package.json").version || "unknown");
  } catch (e) {
    cachedCertdVersion = "unknown";
  }
  return cachedCertdVersion;
}
