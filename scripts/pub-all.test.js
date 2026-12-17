import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const scriptPath = fileURLToPath(new URL('./pub-all.js', import.meta.url));

for (const launcher of ['npm', 'pnpm']) {
  test(`Windows 下通过 ${launcher} 启动时使用 pnpm 枚举和发布包`, { skip: process.platform !== 'win32' }, () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'certd-pub-all-'));
    try {
      const binDir = path.join(tempDir, 'bin');
      const pnpmCli = path.join(binDir, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs');
      const npmCli = path.join(tempDir, 'npm-cli.cjs');
      const packageDir = path.join(tempDir, 'workspace');
      const callsFile = path.join(tempDir, 'calls.jsonl');
      fs.mkdirSync(path.dirname(pnpmCli), { recursive: true });
      fs.mkdirSync(packageDir);
      fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: 'test-package', scripts: { pub: 'mock-publish' } }));
      fs.writeFileSync(npmCli, 'console.log(JSON.stringify({ name: "root" }));');
      fs.writeFileSync(pnpmCli, `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TEST_CALLS_FILE, JSON.stringify(args) + '\\n');
if (args[0] === 'list') {
  console.log(JSON.stringify([
    { name: 'root', path: process.cwd() },
    { name: 'test-package', path: process.env.TEST_PACKAGE_DIR }
  ]));
}
`);
      const env = { ...process.env, npm_execpath: npmCli, TEST_CALLS_FILE: callsFile, TEST_PACKAGE_DIR: packageDir };
      // 清理大小写不同的 PATH，确保测试只使用模拟的全局 pnpm 安装。
      for (const key of Object.keys(env)) {
        if (key.toLowerCase() === 'path') {
          delete env[key];
        }
      }
      env.PATH = binDir;
      if (launcher === 'pnpm') {
        env.npm_execpath = pnpmCli;
      }
      const result = spawnSync(process.execPath, [scriptPath], { cwd: tempDir, env, encoding: 'utf8', shell: false });

      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /发现 2 个 workspace 包/);
      const calls = fs.readFileSync(callsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(calls, [
        ['list', '-r', '--depth', '-1', '--json'],
        ['--dir', packageDir, 'run', 'pub'],
      ]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
}
