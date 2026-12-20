import fs from "node:fs";
import { spawn } from "node:child_process";
import type { ILogger } from "@certd/basic";

export const DEFAULT_BACKUP_TIMEOUT_MS = 30 * 60 * 1000;

const SAFE_ENV_KEYS = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "ComSpec",
  "COMSPEC",
  "WINDIR",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "HOME",
  "USERPROFILE",
  "LD_LIBRARY_PATH",
  "DYLD_LIBRARY_PATH",
];

export function buildIsolatedEnv(
  overrides: Record<string, string | undefined> = {},
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_KEYS) {
    const value = baseEnv[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

type ProcessResult = {
  stdout: string;
  stderr: string;
};

export type RunProcessOptions = {
  cmd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  logger: ILogger;
  captureStdout?: boolean;
  stdinPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  secrets?: string[];
  killGraceMs?: number;
};

export async function runProcess(opts: RunProcessOptions): Promise<ProcessResult> {
  const { cmd, args, env, logger, captureStdout, stdinPath, timeoutMs, signal, secrets } = opts;
  const killGraceMs = opts.killGraceMs === undefined ? 3000 : opts.killGraceMs;
  logger.info(`执行数据库备份命令：${cmd}`);
  if (signal?.aborted) {
    throw new Error("数据库备份已取消");
  }
  return await new Promise((resolve, reject) => {
    const useProcessGroup = process.platform !== "win32";
    const child = spawn(cmd, args, {
      env,
      shell: false,
      windowsHide: true,
      detached: useProcessGroup,
      stdio: [stdinPath ? "pipe" : "ignore", "pipe", "pipe"],
    });
    let stdinStream: fs.ReadStream | undefined;
    const processGroupId = useProcessGroup ? child.pid : undefined;
    let stdout = "";
    let stderr = "";
    let settled = false;
    let finalizing = false;
    let abortError: Error | undefined;
    let abortTime = 0;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const maxOutputLength = 16 * 1024;
    const append = (current: string, chunk: Buffer) => {
      if (current.length >= maxOutputLength) {
        return current;
      }
      return (current + chunk.toString()).slice(0, maxOutputLength);
    };
    const sanitize = (text: string) => {
      let result = text;
      for (const secret of secrets || []) {
        if (secret) {
          result = result.split(secret).join("***");
        }
      }
      return result;
    };
    const clearTimers = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };
    const killProcessTree = (force: boolean) => {
      const pid = child.pid;
      if (!pid) {
        return;
      }
      if (process.platform === "win32") {
        const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          shell: false,
          windowsHide: true,
          stdio: "ignore",
        });
        killer.on("error", () => {
          try {
            child.kill();
          } catch (e) {
            // 进程可能已经退出
          }
        });
        return;
      }
      const signal = force ? "SIGKILL" : "SIGTERM";
      try {
        process.kill(-pid, signal);
      } catch (e) {
        try {
          child.kill(signal);
        } catch (innerError) {
          // 进程可能已经退出
        }
      }
    };
    const isProcessGroupAlive = () => {
      if (!processGroupId) {
        return false;
      }
      try {
        process.kill(-processGroupId, 0);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === "EPERM";
      }
    };
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const cleanupProcessGroup = async () => {
      if (process.platform === "win32" || !processGroupId) {
        return;
      }
      if (!isProcessGroupAlive()) {
        return;
      }
      try {
        process.kill(-processGroupId, "SIGTERM");
      } catch (e) {
        // 进程组可能已经退出
      }
      const deadline = (abortTime || Date.now()) + killGraceMs;
      while (isProcessGroupAlive()) {
        if (Date.now() >= deadline) {
          break;
        }
        await sleep(25);
      }
      if (isProcessGroupAlive()) {
        try {
          process.kill(-processGroupId, "SIGKILL");
        } catch (e) {
          // 进程组可能已经退出
        }
        const killDeadline = Date.now() + 2000;
        while (isProcessGroupAlive() && Date.now() < killDeadline) {
          await sleep(25);
        }
      }
      if (isProcessGroupAlive()) {
        logger.warn("数据库备份子进程组在终止后仍有残留进程");
      }
    };
    const onAbort = () => {
      abortProcess(new Error("数据库备份已取消"));
    };
    const abortProcess = (error: Error) => {
      if (abortError || settled) {
        return;
      }
      abortError = error;
      abortTime = Date.now();
      killProcessTree(false);
      killTimer = setTimeout(() => {
        if (!settled) {
          killProcessTree(true);
        }
      }, killGraceMs);
    };
    const finish = (error?: Error, result?: ProcessResult) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimers();
      if (stdinStream) {
        stdinStream.destroy();
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      if (error) {
        reject(error);
      } else {
        resolve(result as ProcessResult);
      }
    };
    const finalize = (callback: () => void) => {
      if (finalizing || settled) {
        return;
      }
      finalizing = true;
      cleanupProcessGroup()
        .catch(() => undefined)
        .finally(() => {
          callback();
        });
    };

    if (stdinPath) {
      stdinStream = fs.createReadStream(stdinPath);
      stdinStream.on("error", error => {
        abortProcess(new Error(`读取恢复数据文件失败：${error.message}`));
      });
      child.stdin?.on("error", () => {
        // 子进程提前退出时忽略 EPIPE，由 close 事件给出真实错误
      });
      stdinStream.pipe(child.stdin as NodeJS.WritableStream);
    }
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const effectiveTimeout = timeoutMs === undefined ? DEFAULT_BACKUP_TIMEOUT_MS : timeoutMs;
    if (effectiveTimeout > 0) {
      timeoutTimer = setTimeout(() => {
        abortProcess(new Error(`${cmd} 执行超时（${effectiveTimeout}ms）`));
      }, effectiveTimeout);
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (captureStdout) {
        stdout = append(stdout, chunk);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });
    child.on("error", error => {
      finalize(() => {
        if (abortError) {
          finish(abortError);
          return;
        }
        finish(error);
      });
    });
    child.on("close", code => {
      finalize(() => {
        if (abortError) {
          finish(abortError);
          return;
        }
        if (code === 0) {
          finish(undefined, { stdout, stderr });
          return;
        }
        const detail = sanitize(stderr.trim());
        const message = detail ? `${cmd} 执行失败：${detail}` : `${cmd} 执行失败，退出码 ${code}`;
        finish(new Error(message));
      });
    });
  });
}

export function isCommandNotFound(error: unknown) {
  return (error as any)?.code === "ENOENT";
}
