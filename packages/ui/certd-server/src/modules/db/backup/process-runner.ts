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
  timeoutMs?: number;
  signal?: AbortSignal;
  secrets?: string[];
};

export async function runProcess(opts: RunProcessOptions): Promise<ProcessResult> {
  const { cmd, args, env, logger, captureStdout, timeoutMs, signal, secrets } = opts;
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
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let abortError: Error | undefined;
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
    const onAbort = () => {
      abortProcess(new Error("数据库备份已取消"));
    };
    const abortProcess = (error: Error) => {
      if (abortError || settled) {
        return;
      }
      abortError = error;
      killProcessTree(false);
      killTimer = setTimeout(() => {
        if (!settled) {
          killProcessTree(true);
        }
      }, 3000);
    };
    const finish = (error?: Error, result?: ProcessResult) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimers();
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      if (error) {
        reject(error);
      } else {
        resolve(result as ProcessResult);
      }
    };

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
      if (abortError) {
        finish(abortError);
        return;
      }
      finish(error);
    });
    child.on("close", code => {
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
}

export function isCommandNotFound(error: unknown) {
  return (error as any)?.code === "ENOENT";
}
