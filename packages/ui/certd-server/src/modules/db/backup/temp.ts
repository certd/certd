import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export async function withTempDir<T>(prefix: string, callback: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    await fs.promises.chmod(dir, 0o700);
    return await callback(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}
