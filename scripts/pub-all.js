import childProcess from 'child_process';
import fs from 'fs';
import path from 'path';

function run(command, args, options = {}) {
  const result = childProcess.spawnSync(command, args, {
    stdio: options.stdio ?? 'pipe',
    encoding: 'utf-8',
    ...options,
    shell: false,
  });

  if (result.error) {
    throw result.error;
  }

  return result;
}

function printOutput(result) {
  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
}

function runPnpm(args, options = {}) {
  if (process.platform === 'win32') {
    const currentCli = process.env.npm_execpath;
    if (currentCli && /^pnpm\.(cjs|js)$/i.test(path.basename(currentCli))) {
      return run(process.execPath, [currentCli, ...args], options);
    }
    // npm run 的 npm_execpath 指向 npm；从 PATH 定位 pnpm，避免执行 .cmd 时引入 shell。
    for (const binDir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      const executable = path.join(binDir, 'pnpm.exe');
      if (fs.existsSync(executable)) {
        return run(executable, args, options);
      }
      const candidates = [
        path.join(binDir, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
        path.join(binDir, 'node_modules', 'corepack', 'dist', 'pnpm.js'),
      ];
      for (const pnpmCli of candidates) {
        if (fs.existsSync(pnpmCli)) {
          return run(process.execPath, [pnpmCli, ...args], options);
        }
      }
    }
    throw new Error('未找到 pnpm CLI，请确认 pnpm 已安装并加入 PATH');
  }
  return run('pnpm', args, options);
}

function isAlreadyPublishedError(result) {
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  return output.includes('You cannot publish over the previously published versions');
}

function getWorkspacePackages() {
  const result = runPnpm(['list', '-r', '--depth', '-1', '--json'], {
    stdio: 'pipe',
  });

  if (result.status !== 0) {
    console.error(result.stderr);
    throw new Error('获取 workspace 包列表失败');
  }
  const packages = JSON.parse(result.stdout);
  console.log(`[pub_all] 发现 ${packages.length} 个 workspace 包`);
  return packages;
}

function hasPubScript(packagePath) {
  const packageJsonPath = path.join(packagePath, 'package.json');
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
  return Boolean(packageJson.scripts?.pub);
}

const packages = getWorkspacePackages().filter(item => item.name !== 'root');
let skippedCount = 0;
let alreadyPublishedCount = 0;

for (const item of packages) {
  const packagePath = item.path;

  if (!hasPubScript(packagePath)) {
    skippedCount++;
    console.log(`[pub_all] 跳过 ${item.name}，未定义 pub 脚本`);
    continue;
  }

  console.log(`\n[pub_all] 开始发布 ${item.name}`);
  const result = runPnpm(['--dir', packagePath, 'run', 'pub']);
  printOutput(result);

  if (result.status === 0) {
    console.log(`[pub_all] ${item.name} 发布完成`);
  } else if (isAlreadyPublishedError(result)) {
    alreadyPublishedCount++;
    console.warn(`[pub_all] ${item.name} 当前版本已发布，继续发布其他包`);
  } else {
    console.error(`[pub_all] ${item.name} 发布失败，停止发布`);
    process.exit(result.status ?? 1);
  }
}

console.log(`\n[pub_all] 发布任务完成，跳过 ${skippedCount} 个未定义 pub 脚本的包，${alreadyPublishedCount} 个包版本已存在`);
