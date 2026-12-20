import fs from "node:fs";
import crypto from "node:crypto";

export async function hashFile(filePath: string): Promise<{ size: number; sha256: string }> {
  return await new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    let size = 0;
    const stream = fs.createReadStream(filePath);
    stream.on("data", chunk => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      hash.update(buffer);
    });
    stream.on("error", reject);
    stream.on("end", () => {
      resolve({ size, sha256: hash.digest("hex") });
    });
  });
}
