import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

describe("ACME HTTP-01 真实 HTTP 请求", function (this: any) {
  this.timeout(60000);

  it("在隔离 mount/network namespace 中完成真实 HTTP 请求与失败场景", function (this: any) {
    const preflight = spawnSync("unshare", ["-m", "-n", "true"], { encoding: "utf8" });
    if (preflight.status !== 0) {
      this.skip();
    }
    const currentFile = fileURLToPath(import.meta.url);
    const networkModule = path.resolve(path.dirname(currentFile), "../protocol/acme-network.ts");
    const networkUrl = pathToFileURL(networkModule).href;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "certd-acme-http-test-"));
    const childScript = path.join(dir, "child.mjs");
    fs.writeFileSync(
      childScript,
      `
import assert from "node:assert/strict";
import http from "node:http";
import { fetchHttpChallenge } from ${JSON.stringify(networkUrl)};

const token = "token-1";
const expected = "token-1.thumbprint";
const server = http.createServer((req, res) => {
  if (req.url === "/.well-known/acme-challenge/" + token) {
    res.writeHead(200);
    res.end(expected);
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(80, "203.0.114.2", resolve);
});
try {
  await fetchHttpChallenge("http-acme-test.example", token, expected);
  await assert.rejects(() => fetchHttpChallenge("http-acme-test.example", token, "wrong"), /HTTP-01校验内容不匹配/);
  await assert.rejects(() => fetchHttpChallenge("http-acme-test.example", "missing-token", expected), /HTTP-01校验/);
} finally {
  await new Promise(resolve => server.close(() => resolve()));
}
`,
      "utf8"
    );
    const shell = `
set -e
tmp=$(mktemp)
cp /etc/hosts "$tmp"
trap 'ip addr del 203.0.114.2/32 dev lo 2>/dev/null || true; umount /etc/hosts 2>/dev/null || true; rm -f "$tmp"; rm -rf "$CHILD_DIR"' EXIT
printf '\\n203.0.114.2 http-acme-test.example\\n' >> "$tmp"
mount --bind "$tmp" /etc/hosts
ip link set lo up
ip addr add 203.0.114.2/32 dev lo
node --no-warnings --loader ts-node/esm "$CHILD_SCRIPT"
`;
    const result = spawnSync("unshare", ["-m", "-n", "--propagation", "private", "bash", "-c", shell], {
      cwd: process.cwd(),
      env: { ...process.env, CHILD_SCRIPT: childScript, CHILD_DIR: dir },
      encoding: "utf8",
    });
    fs.rmSync(dir, { recursive: true, force: true });
    if (result.status !== 0) {
      const output = `${result.stdout || ""}\n${result.stderr || ""}`;
      if (/Operation not permitted|Permission denied|cannot mount|mount:/i.test(output)) {
        this.skip();
      }
      assert.equal(result.status, 0, output);
    }
  });
});
