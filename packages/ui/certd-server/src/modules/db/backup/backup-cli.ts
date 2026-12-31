import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withTempDir } from "./common.js";
import { decryptBackupFile, detectBackupEncryption, extractBackupZipEntryToFile, listBackupZipEntries, readBackupZipManifest, verifyBackupZip, type BackupEncryption } from "./archive.js";
import { inspectBackupEnvelope, isBackupEnvelope, verifyBackupEnvelope, type BackupEnvelopeInfo } from "./envelope.js";
import { getSigningPublicKeyId, normalizeSigningPublicKeyPem, verifyBackupManifestSignature } from "./signing.js";

const COMMANDS = ["inspect", "verify", "check", "extract"] as const;
type Command = (typeof COMMANDS)[number];

type CliOptions = {
  command: Command;
  filePath: string;
  publicKeyFiles: string[];
  privateKeyPath?: string;
  privateKeyPassword?: string;
  zipPassword?: string;
  outputDir?: string;
  force: boolean;
  allowUntrusted: boolean;
  json: boolean;
};

class CliError extends Error {
  exitCode: number;
  constructor(message: string, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function usage() {
  return `用法：
  scripts/backup-verify.sh <command> <backup-file> [options]

命令：
  inspect   查看备份格式、外层签名元数据（不验签、不解密）
  verify    校验完整性；Envelope 仅流式验证外层签名与 Payload（无需解密凭据），旧格式按旧流程校验
  check     完整校验：外层验签 + 解密 + ZIP/Manifest 签名 + 文件摘要
  extract   在 check 基础上解压全部内容到 --output 目录

选项：
  --public-key <file>             受信任的 RSA 公钥 PEM 文件，可重复传入
  --private-key <file>            RSA 私钥 PEM 文件（解密 .enc.cdbk / .zip.enc）
  --private-key-password <value>  私钥口令；也可用环境变量 CERTD_BACKUP_PRIVATE_KEY_PASSWORD
  --password <value>              ZIP 密码；也可用环境变量 CERTD_BACKUP_ZIP_PASSWORD
  --output <dir>                  extract 输出目录（必填）
  --force                         extract 时允许覆盖输出目录中的同名文件
  --allow-untrusted               允许签名有效但来源未提供受信任公钥的备份继续校验/解压（会给出警告）
  --json                          输出 JSON 报告
  --help, -h                      显示帮助

退出码：
  0 校验通过且来源受信任（或 inspect 成功）
  1 格式、签名或摘要校验失败
  2 签名有效但无法确认来源可信，或缺少必要凭据/参数

工具边界：
  本工具是 Certd 仓库内离线校验 CLI，依赖 Certd 仓库源码或构建产物以及 certd-server 的 Node 依赖；
  无需启动 Certd 服务和连接数据库，但不是无需源码/依赖即可分发的独立发行版工具。
  独立发行版 CLI 与公开的 CDBK 格式规范作为后续发布要求单列维护。

示例：
  scripts/backup-verify.sh inspect backup.zip.cdbk
  scripts/backup-verify.sh verify backup.zip.cdbk --public-key certd-public.pem
  scripts/backup-verify.sh check backup-encrypt.enc.cdbk --public-key certd-public.pem --private-key backup-private.pem
  scripts/backup-verify.sh extract backup-encrypt.zip.cdbk --public-key certd-public.pem --password pass --output ./backup-out
`;
}

function parseArgs(argv: string[]): CliOptions {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    throw new CliError(usage(), 0);
  }
  const command = argv[0] as Command;
  if (!COMMANDS.includes(command)) {
    throw new CliError(`未知命令：${argv[0]}\n\n${usage()}`, 1);
  }
  const filePath = argv[1];
  if (!filePath || filePath.startsWith("-")) {
    throw new CliError(`缺少备份文件路径\n\n${usage()}`, 1);
  }
  const options: CliOptions = {
    command,
    filePath,
    publicKeyFiles: [],
    force: false,
    allowUntrusted: false,
    json: false,
  };
  const readValue = (index: number, option: string) => {
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new CliError(`选项 ${option} 缺少值`, 1);
    }
    return value;
  };
  for (let index = 2; index < argv.length; index++) {
    const option = argv[index];
    if (option === "--public-key") {
      options.publicKeyFiles.push(readValue(index, option));
      index += 1;
    } else if (option === "--private-key") {
      options.privateKeyPath = readValue(index, option);
      index += 1;
    } else if (option === "--private-key-password") {
      options.privateKeyPassword = readValue(index, option);
      index += 1;
    } else if (option === "--password") {
      options.zipPassword = readValue(index, option);
      index += 1;
    } else if (option === "--output") {
      options.outputDir = readValue(index, option);
      index += 1;
    } else if (option === "--force") {
      options.force = true;
    } else if (option === "--allow-untrusted") {
      options.allowUntrusted = true;
    } else if (option === "--json") {
      options.json = true;
    } else {
      throw new CliError(`未知选项：${option}\n\n${usage()}`, 1);
    }
  }
  options.privateKeyPassword = options.privateKeyPassword ?? process.env.CERTD_BACKUP_PRIVATE_KEY_PASSWORD;
  options.zipPassword = options.zipPassword ?? process.env.CERTD_BACKUP_ZIP_PASSWORD;
  if (command === "extract" && !options.outputDir) {
    throw new CliError("extract 命令需要 --output <dir>", 1);
  }
  return options;
}

async function readTextFile(filePath: string, label: string): Promise<string> {
  try {
    return (await fs.promises.readFile(filePath, "utf8")).trim();
  } catch (e: any) {
    throw new CliError(`${label}读取失败：${filePath}（${e?.message || e}）`, 1);
  }
}

async function loadTrustedPublicKeys(options: CliOptions): Promise<string[]> {
  const keys: string[] = [];
  for (const file of options.publicKeyFiles) {
    const pem = await readTextFile(file, "受信任公钥");
    try {
      keys.push(normalizeSigningPublicKeyPem(pem));
    } catch (e: any) {
      throw new CliError(`受信任公钥无效（${file}）：${e?.message || e}`, 1);
    }
  }
  return keys;
}

function findTrustedKeyId(keyId: string, publicKeys: string[]): string | undefined {
  for (const publicKeyPem of publicKeys) {
    try {
      if (getSigningPublicKeyId(publicKeyPem) === keyId) {
        return keyId;
      }
    } catch (e) {
      continue;
    }
  }
  return undefined;
}

function assertTrusted(keyId: string, publicKeys: string[], allowUntrusted: boolean, label: string) {
  if (findTrustedKeyId(keyId, publicKeys)) {
    return true;
  }
  if (allowUntrusted) {
    return false;
  }
  throw new CliError(`${label}公钥不受信任（指纹: ${keyId}），请通过 --public-key 提供受信任公钥，或显式使用 --allow-untrusted`, 2);
}

async function readPrivateKey(options: CliOptions): Promise<string | undefined> {
  if (!options.privateKeyPath) {
    return undefined;
  }
  return await readTextFile(options.privateKeyPath, "RSA私钥");
}

function requireZipPassword(options: CliOptions) {
  if (!options.zipPassword) {
    throw new CliError("备份ZIP已使用密码加密，请通过 --password 或环境变量 CERTD_BACKUP_ZIP_PASSWORD 提供密码", 1);
  }
  return options.zipPassword;
}

async function decryptToZip(opts: { payloadPath: string; tempDir: string; encryption: BackupEncryption; options: CliOptions }): Promise<{ zipPath: string; zipPassword?: string }> {
  const { payloadPath, tempDir, encryption, options } = opts;
  if (encryption === "none") {
    return { zipPath: payloadPath };
  }
  if (encryption === "password") {
    return { zipPath: payloadPath, zipPassword: requireZipPassword(options) };
  }
  if (encryption === "key") {
    const privateKey = await readPrivateKey(options);
    if (!privateKey) {
      throw new CliError("备份已使用RSA公钥加密，请通过 --private-key 提供对应私钥文件", 1);
    }
    const zipPath = path.join(tempDir, "decrypted_backup.zip");
    try {
      await decryptBackupFile({
        inputPath: payloadPath,
        outputPath: zipPath,
        privateKey,
        passphrase: options.privateKeyPassword,
      });
    } catch (e: any) {
      throw new CliError(`备份解密失败：${e?.message || e}`, 1);
    }
    return { zipPath };
  }
  throw new CliError("备份文件格式无效或不是支持的备份归档", 1);
}

function buildEnvelopeReport(info: BackupEnvelopeInfo, publicKeys: string[], trusted: boolean, verified = true) {
  return {
    format: "envelope",
    formatVersion: info.version,
    payloadLength: info.payloadLength,
    encryptionMode: info.encryptionMode,
    keyId: info.keyId,
    instanceId: info.instanceId,
    createdAt: info.createdAt,
    signatureAlgorithm: info.signatureAlgorithm,
    signatureVerified: verified,
    payloadVerified: verified,
    trusted: verified ? trusted : false,
    publicKeyPem: info.publicKeyPem,
  };
}

async function inspectBackup(options: CliOptions, publicKeys: string[]) {
  const filePath = path.resolve(options.filePath);
  const stat = await fs.promises.stat(filePath).catch(() => null);
  if (!stat?.isFile()) {
    throw new CliError(`备份文件不存在或不是普通文件：${filePath}`, 1);
  }
  if (await isBackupEnvelope(filePath)) {
    const info = await inspectBackupEnvelope(filePath);
    return buildEnvelopeReport(info, publicKeys, Boolean(findTrustedKeyId(info.keyId, publicKeys)), false);
  }
  const encryption = await detectBackupEncryption(filePath);
  if (encryption === "unknown") {
    throw new CliError("备份文件格式无效或不是支持的备份归档", 1);
  }
  const report: any = {
    format: "legacy",
    file: filePath,
    size: stat.size,
    encryption: encryption === "none" ? "plain" : encryption,
    outerSignatureVerified: false,
    legacy: true,
    warning: "旧格式备份无外层签名验证，仅支持原有 Manifest 签名与文件摘要校验",
  };
  if (encryption === "none") {
    try {
      const manifest = await readBackupZipManifest(filePath);
      report.manifest = {
        database_type: manifest.database_type,
        created_at: manifest.created_at,
        backup_source: manifest.backup_source,
        file_count: Array.isArray(manifest.files) ? manifest.files.length : 0,
        signature_status: verifyBackupManifestSignature(manifest, publicKeys).status,
      };
    } catch (e: any) {
      report.manifest_error = e?.message || String(e);
    }
  }
  return report;
}

async function verifyEnvelopeOuter(options: CliOptions, publicKeys: string[]) {
  const filePath = path.resolve(options.filePath);
  const verification = await verifyBackupEnvelope(filePath);
  if (!verification.valid || !verification.info) {
    throw new CliError(`外层签名校验失败：${verification.reason || "签名不匹配"}`, 1);
  }
  const info = verification.info;
  const trusted = assertTrusted(info.keyId, publicKeys, options.allowUntrusted, "外层签名");
  return buildEnvelopeReport(info, publicKeys, trusted);
}

async function verifyEnvelopeFull(options: CliOptions, publicKeys: string[]) {
  const filePath = path.resolve(options.filePath);
  return await withTempDir("certd_backup_cli_", async tempDir => {
    const payloadPath = path.join(tempDir, "payload.backup");
    const verification = await verifyBackupEnvelope(filePath, { extractToPath: payloadPath });
    if (!verification.valid || !verification.info) {
      throw new CliError(`外层签名校验失败：${verification.reason || "签名不匹配"}`, 1);
    }
    const info = verification.info;
    const outerTrusted = assertTrusted(info.keyId, publicKeys, options.allowUntrusted, "外层签名");
    const actualEncryption = await detectBackupEncryption(payloadPath);
    if (actualEncryption === "unknown" || actualEncryption !== info.encryptionMode) {
      throw new CliError("备份Envelope声明的加密模式与Payload实际格式不一致", 1);
    }
    const { zipPath, zipPassword } = await decryptToZip({ payloadPath, tempDir, encryption: info.encryptionMode, options });
    const manifest = await verifyBackupZip(zipPath, { password: zipPassword });
    const manifestSignature = verifyBackupManifestSignature(manifest, publicKeys);
    if (manifestSignature.status === "invalid" || manifestSignature.status === "unsigned") {
      throw new CliError(`Manifest签名校验失败：${manifestSignature.reason || manifestSignature.status}`, 1);
    }
    if (!manifest.signature || manifest.signature.key_id !== info.keyId || manifest.signature.instance_id !== info.instanceId) {
      throw new CliError("备份外层签名与内部Manifest签名的来源身份不一致", 1);
    }
    const manifestTrusted = manifestSignature.status === "valid";
    if (!manifestTrusted && !options.allowUntrusted) {
      throw new CliError(`Manifest签名公钥不受信任（指纹: ${manifestSignature.keyId || "unknown"}），请通过 --public-key 提供受信任公钥，或显式使用 --allow-untrusted`, 2);
    }
    if (!manifestTrusted && manifestSignature.signatureValid !== true) {
      throw new CliError("Manifest签名无法完成密码学验证，不能使用 --allow-untrusted 继续", 1);
    }
    const report = {
      ...buildEnvelopeReport(info, publicKeys, outerTrusted && manifestTrusted),
      outerTrusted,
      manifest: {
        databaseType: manifest.database_type,
        createdAt: manifest.created_at,
        backupSource: manifest.backup_source,
        fileCount: manifest.files?.length || 0,
        signatureStatus: manifestSignature.status,
        trusted: manifestTrusted,
      },
      extracted: [] as Array<{ name: string; size: number }>,
    };
    if (options.command === "extract") {
      report.extracted = await extractArchiveToDirectory({
        zipPath,
        zipPassword,
        outputDir: options.outputDir as string,
        force: options.force,
      });
    }
    return report;
  });
}

async function verifyLegacy(options: CliOptions, publicKeys: string[]) {
  const filePath = path.resolve(options.filePath);
  const encryption = await detectBackupEncryption(filePath);
  if (encryption === "unknown") {
    throw new CliError("备份文件格式无效或不是支持的备份归档", 1);
  }
  return await withTempDir("certd_backup_cli_legacy_", async tempDir => {
    const { zipPath, zipPassword } = await decryptToZip({ payloadPath: filePath, tempDir, encryption, options });
    const manifest = await verifyBackupZip(zipPath, { password: zipPassword });
    const manifestSignature = verifyBackupManifestSignature(manifest, publicKeys);
    if (manifestSignature.status === "invalid" || manifestSignature.status === "unsigned") {
      throw new CliError(`Manifest签名校验失败：${manifestSignature.reason || manifestSignature.status}`, 1);
    }
    const manifestTrusted = manifestSignature.status === "valid";
    if (!manifestTrusted && !options.allowUntrusted) {
      throw new CliError(`Manifest签名公钥不受信任（指纹: ${manifestSignature.keyId || "unknown"}），请通过 --public-key 提供受信任公钥，或显式使用 --allow-untrusted`, 2);
    }
    if (!manifestTrusted && manifestSignature.signatureValid !== true) {
      throw new CliError("Manifest签名无法完成密码学验证，不能使用 --allow-untrusted 继续", 1);
    }
    const report: any = {
      format: "legacy",
      file: filePath,
      encryption: encryption === "none" ? "plain" : encryption,
      outerSignatureVerified: false,
      legacy: true,
      warning: "旧格式备份无外层签名验证，已按原有 Manifest 签名与文件摘要校验",
      manifest: {
        databaseType: manifest.database_type,
        createdAt: manifest.created_at,
        backupSource: manifest.backup_source,
        fileCount: manifest.files?.length || 0,
        signatureStatus: manifestSignature.status,
        trusted: manifestTrusted,
      },
      extracted: [] as Array<{ name: string; size: number }>,
    };
    if (options.command === "extract") {
      report.extracted = await extractArchiveToDirectory({
        zipPath,
        zipPassword,
        outputDir: options.outputDir as string,
        force: options.force,
      });
    }
    return report;
  });
}

export function safeOutputPath(rootDir: string, entryName: string): string {
  const normalized = String(entryName || "").replaceAll("\\", "/");
  if (!normalized || normalized.includes("\0") || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new CliError(`ZIP条目路径不安全：${entryName}`, 1);
  }
  const segments = normalized.split("/");
  if (segments.some(segment => segment === "" || segment === "." || segment === "..")) {
    throw new CliError(`ZIP条目路径不安全：${entryName}`, 1);
  }
  const target = path.resolve(rootDir, normalized);
  const resolvedRoot = path.resolve(rootDir);
  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
    throw new CliError(`ZIP条目路径越界：${entryName}`, 1);
  }
  return target;
}

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0;
const SAFE_DIR_OPEN_FLAGS = fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW;
const SAFE_FILE_CREATE_EXCL_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW;
const SAFE_FILE_READ_FLAGS = fs.constants.O_RDONLY | O_NOFOLLOW;

type SafeDirectory = {
  handle: fs.promises.FileHandle;
  displayPath: string;
  refPath: string;
};

function supportsProcFdTraversal() {
  return process.platform === "linux" && fs.existsSync("/proc/self/fd");
}

async function lstatIfExists(targetPath: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(targetPath);
  } catch (e: any) {
    if (e?.code === "ENOENT") {
      return null;
    }
    throw e;
  }
}

function assertSafeExistingDirectory(stat: fs.Stats, displayPath: string) {
  if (stat.isSymbolicLink()) {
    throw new CliError(`输出路径包含符号链接，拒绝解压：${displayPath}`, 1);
  }
  if (!stat.isDirectory()) {
    throw new CliError(`输出路径不是目录：${displayPath}`, 1);
  }
}

async function openSafeOutputRoot(outputDir: string, useDirFd: boolean): Promise<SafeDirectory> {
  const resolved = path.resolve(outputDir);
  const fsRoot = path.parse(resolved).root;
  if (resolved === fsRoot) {
    throw new CliError(`不允许直接解压到文件系统根目录：${resolved}`, 1);
  }
  const relative = resolved.slice(fsRoot.length);
  const segments = relative.split(path.sep).filter(Boolean);
  if (useDirFd) {
    let current: SafeDirectory | null = null;
    try {
      const rootHandle = await fs.promises.open(fsRoot, SAFE_DIR_OPEN_FLAGS);
      current = {
        handle: rootHandle,
        displayPath: fsRoot,
        refPath: `/proc/self/fd/${rootHandle.fd}`,
      };
      const rootStat = await rootHandle.stat();
      if (!rootStat.isDirectory()) {
        throw new CliError(`文件系统根路径不是目录：${fsRoot}`, 1);
      }
      for (const segment of segments) {
        const next = await openOrCreateSafeChildDirectory(current, segment, true);
        await current.handle.close().catch(() => undefined);
        current = next;
      }
      return current;
    } catch (e) {
      if (current) {
        await current.handle.close().catch(() => undefined);
      }
      if (e instanceof CliError) {
        throw e;
      }
      throw new CliError(`无法安全打开输出目录：${resolved}（${(e as any)?.message || e}）`, 1);
    }
  }
  let currentPath = fsRoot;
  for (const segment of segments) {
    currentPath = path.join(currentPath, segment);
    let stat = await lstatIfExists(currentPath);
    if (!stat) {
      try {
        await fs.promises.mkdir(currentPath, { mode: 0o700 });
      } catch (e: any) {
        if (e?.code !== "EEXIST") {
          throw new CliError(`创建输出目录失败：${currentPath}（${e?.message || e}）`, 1);
        }
      }
      stat = await lstatIfExists(currentPath);
      if (!stat) {
        throw new CliError(`创建输出目录失败：${currentPath}`, 1);
      }
    }
    assertSafeExistingDirectory(stat, currentPath);
  }
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(resolved, SAFE_DIR_OPEN_FLAGS);
  } catch (e: any) {
    const stat = await lstatIfExists(resolved).catch(() => null);
    if (stat?.isSymbolicLink()) {
      throw new CliError(`输出路径包含符号链接，拒绝解压：${resolved}`, 1);
    }
    throw new CliError(`无法安全打开输出目录：${resolved}（${e?.message || e}）`, 1);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isDirectory()) {
      throw new CliError(`输出路径不是目录：${resolved}`, 1);
    }
    return {
      handle,
      displayPath: resolved,
      refPath: resolved,
    };
  } catch (e) {
    await handle.close().catch(() => undefined);
    throw e;
  }
}

async function openOrCreateSafeChildDirectory(parent: SafeDirectory, segment: string, useDirFd: boolean): Promise<SafeDirectory> {
  const childDisplayPath = path.join(parent.displayPath, segment);
  const childRefPath = path.join(parent.refPath, segment);
  let stat = await lstatIfExists(childRefPath);
  if (stat) {
    assertSafeExistingDirectory(stat, childDisplayPath);
  } else {
    try {
      await fs.promises.mkdir(childRefPath, { mode: 0o700 });
    } catch (e: any) {
      if (e?.code !== "EEXIST") {
        throw new CliError(`创建输出子目录失败：${childDisplayPath}（${e?.message || e}）`, 1);
      }
    }
    stat = await lstatIfExists(childRefPath);
    if (!stat) {
      throw new CliError(`创建输出子目录失败：${childDisplayPath}`, 1);
    }
    assertSafeExistingDirectory(stat, childDisplayPath);
  }
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(childRefPath, SAFE_DIR_OPEN_FLAGS);
  } catch (e: any) {
    const latest = await lstatIfExists(childRefPath).catch(() => null);
    if (latest?.isSymbolicLink()) {
      throw new CliError(`输出目录包含符号链接，拒绝解压：${childDisplayPath}`, 1);
    }
    throw new CliError(`无法安全打开输出目录：${childDisplayPath}（${e?.message || e}）`, 1);
  }
  try {
    const openedStat = await handle.stat();
    if (!openedStat.isDirectory()) {
      throw new CliError(`输出路径不是目录：${childDisplayPath}`, 1);
    }
    return {
      handle,
      displayPath: childDisplayPath,
      refPath: useDirFd ? `/proc/self/fd/${handle.fd}` : childDisplayPath,
    };
  } catch (e) {
    await handle.close().catch(() => undefined);
    throw e;
  }
}

async function withSafeParentDirectory<T>(root: SafeDirectory, segments: string[], useDirFd: boolean, callback: (parent: SafeDirectory, targetRefPath: string, targetDisplayPath: string) => Promise<T>): Promise<T> {
  const openedDirs: SafeDirectory[] = [];
  let current = root;
  try {
    for (let index = 0; index < segments.length - 1; index++) {
      const child = await openOrCreateSafeChildDirectory(current, segments[index], useDirFd);
      openedDirs.push(child);
      current = child;
    }
    const fileName = segments[segments.length - 1];
    const targetRefPath = path.join(current.refPath, fileName);
    const targetDisplayPath = path.join(current.displayPath, fileName);
    return await callback(current, targetRefPath, targetDisplayPath);
  } finally {
    for (const dir of openedDirs.reverse()) {
      await dir.handle.close().catch(() => undefined);
    }
  }
}

async function copyExclusiveNoFollow(sourceRefPath: string, targetRefPath: string, targetDisplayPath: string) {
  let sourceHandle: fs.promises.FileHandle | null = null;
  let targetHandle: fs.promises.FileHandle | null = null;
  let targetCreated = false;
  try {
    sourceHandle = await fs.promises.open(sourceRefPath, SAFE_FILE_READ_FLAGS);
    targetHandle = await fs.promises.open(targetRefPath, SAFE_FILE_CREATE_EXCL_FLAGS, 0o600);
    targetCreated = true;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const readResult = await sourceHandle.read(buffer, 0, buffer.length, null);
      if (readResult.bytesRead <= 0) {
        break;
      }
      let offset = 0;
      while (offset < readResult.bytesRead) {
        const writeResult = await targetHandle.write(buffer, offset, readResult.bytesRead - offset, null);
        if (writeResult.bytesWritten <= 0) {
          throw new Error("写入目标文件失败");
        }
        offset += writeResult.bytesWritten;
      }
    }
    await targetHandle.close();
    targetHandle = null;
    await sourceHandle.close();
    sourceHandle = null;
  } catch (e: any) {
    if (targetHandle) {
      await targetHandle.close().catch(() => undefined);
      targetHandle = null;
    }
    if (targetCreated) {
      await fs.promises.unlink(targetRefPath).catch(() => undefined);
    }
    if (e?.code === "EEXIST") {
      throw new CliError(`目标文件已存在：${targetDisplayPath}（使用 --force 覆盖）`, 1);
    }
    throw new CliError(`写入目标文件失败：${targetDisplayPath}（${e?.message || e}）`, 1);
  } finally {
    if (sourceHandle) {
      await sourceHandle.close().catch(() => undefined);
    }
    if (targetHandle) {
      await targetHandle.close().catch(() => undefined);
    }
  }
}

async function publishExtractedFile(opts: { tempRefPath: string; targetRefPath: string; targetDisplayPath: string; force: boolean }) {
  const currentTarget = await lstatIfExists(opts.targetRefPath);
  if (currentTarget) {
    if (currentTarget.isSymbolicLink()) {
      throw new CliError(`目标路径是符号链接，拒绝解压：${opts.targetDisplayPath}`, 1);
    }
    if (!currentTarget.isFile()) {
      throw new CliError(`目标路径不是普通文件，拒绝解压：${opts.targetDisplayPath}`, 1);
    }
  }
  if (!opts.force) {
    if (currentTarget) {
      throw new CliError(`目标文件已存在：${opts.targetDisplayPath}（使用 --force 覆盖）`, 1);
    }
    try {
      await fs.promises.link(opts.tempRefPath, opts.targetRefPath);
      return;
    } catch (e: any) {
      if (e?.code === "EEXIST") {
        throw new CliError(`目标文件已存在：${opts.targetDisplayPath}（使用 --force 覆盖）`, 1);
      }
      if (!["EPERM", "ENOSYS", "EXDEV", "EOPNOTSUPP"].includes(String(e?.code || ""))) {
        throw new CliError(`写入目标文件失败：${opts.targetDisplayPath}（${e?.message || e}）`, 1);
      }
      await copyExclusiveNoFollow(opts.tempRefPath, opts.targetRefPath, opts.targetDisplayPath);
      return;
    }
  }
  const latestTarget = await lstatIfExists(opts.targetRefPath);
  if (latestTarget?.isSymbolicLink()) {
    throw new CliError(`目标路径是符号链接，拒绝解压：${opts.targetDisplayPath}`, 1);
  }
  if (latestTarget && !latestTarget.isFile()) {
    throw new CliError(`目标路径不是普通文件，拒绝解压：${opts.targetDisplayPath}`, 1);
  }
  try {
    await fs.promises.rename(opts.tempRefPath, opts.targetRefPath);
  } catch (e: any) {
    if (process.platform === "win32" && ["EEXIST", "EPERM", "EACCES"].includes(String(e?.code || ""))) {
      await fs.promises.unlink(opts.targetRefPath).catch(() => undefined);
      await fs.promises.rename(opts.tempRefPath, opts.targetRefPath).catch((retryError: any) => {
        throw new CliError(`覆盖目标文件失败：${opts.targetDisplayPath}（${retryError?.message || retryError}）`, 1);
      });
      return;
    }
    throw new CliError(`覆盖目标文件失败：${opts.targetDisplayPath}（${e?.message || e}）`, 1);
  }
}

async function preflightEntryDestination(root: SafeDirectory, segments: string[], force: boolean) {
  let currentRefPath = root.refPath;
  let currentDisplayPath = root.displayPath;
  for (let index = 0; index < segments.length - 1; index++) {
    const segment = segments[index];
    currentRefPath = path.join(currentRefPath, segment);
    currentDisplayPath = path.join(currentDisplayPath, segment);
    const stat = await lstatIfExists(currentRefPath);
    if (!stat) {
      return;
    }
    assertSafeExistingDirectory(stat, currentDisplayPath);
  }
  const targetRefPath = path.join(currentRefPath, segments[segments.length - 1]);
  const targetDisplayPath = path.join(currentDisplayPath, segments[segments.length - 1]);
  const targetStat = await lstatIfExists(targetRefPath);
  if (!targetStat) {
    return;
  }
  if (targetStat.isSymbolicLink()) {
    throw new CliError(`目标路径是符号链接，拒绝解压：${targetDisplayPath}`, 1);
  }
  if (!targetStat.isFile()) {
    throw new CliError(`目标路径不是普通文件，拒绝解压：${targetDisplayPath}`, 1);
  }
  if (!force) {
    throw new CliError(`目标文件已存在：${targetDisplayPath}（使用 --force 覆盖）`, 1);
  }
}

export async function extractArchiveToDirectory(opts: { zipPath: string; zipPassword?: string; outputDir: string; force: boolean }) {
  const useDirFd = supportsProcFdTraversal();
  const root = await openSafeOutputRoot(opts.outputDir, useDirFd);
  try {
    const existingEntries = await fs.promises.readdir(root.refPath);
    if (existingEntries.length > 0 && !opts.force) {
      throw new CliError(`输出目录非空：${root.displayPath}；请使用空目录或显式添加 --force`, 1);
    }
    const entries = await listBackupZipEntries(opts.zipPath);
    const normalizedEntries = entries.map(entry => {
      const safeTargetPath = safeOutputPath(root.displayPath, entry.name);
      const segments = safeTargetPath.slice(path.resolve(root.displayPath).length + 1).split(path.sep);
      return { entry, segments };
    });
    for (const { segments } of normalizedEntries) {
      await preflightEntryDestination(root, segments, opts.force);
    }
    const extracted: Array<{ name: string; size: number }> = [];
    for (const { entry, segments: normalizedSegments } of normalizedEntries) {
      await withSafeParentDirectory(root, normalizedSegments, useDirFd, async (parent, targetRefPath, targetDisplayPath) => {
        const tempName = `.certd-extract-${crypto.randomBytes(12).toString("hex")}.tmp`;
        const tempRefPath = path.join(parent.refPath, tempName);
        try {
          const result = await extractBackupZipEntryToFile(opts.zipPath, entry.name, tempRefPath, { password: opts.zipPassword });
          if (result.size !== entry.size) {
            throw new CliError(`解压条目大小校验失败：${entry.name}`, 1);
          }
          const tempStat = await lstatIfExists(tempRefPath);
          if (!tempStat || tempStat.isSymbolicLink() || !tempStat.isFile()) {
            throw new CliError(`解压临时文件状态异常：${entry.name}`, 1);
          }
          await publishExtractedFile({
            tempRefPath,
            targetRefPath,
            targetDisplayPath,
            force: opts.force,
          });
          extracted.push({ name: entry.name, size: result.size });
        } finally {
          await fs.promises.rm(tempRefPath, { force: true }).catch(() => undefined);
        }
      });
    }
    return extracted;
  } finally {
    await root.handle.close().catch(() => undefined);
  }
}

function printReport(report: any, options: CliOptions, io: CliIO) {
  if (options.json) {
    io.stdout(JSON.stringify(report, null, 2));
    return;
  }
  io.stdout(`格式: ${report.format}`);
  if (report.format === "envelope") {
    io.stdout(`Envelope版本: ${report.formatVersion}`);
    io.stdout(`签名算法: ${report.signatureAlgorithm}`);
    io.stdout(`外层签名: ${report.signatureVerified ? "有效" : "未验证（inspect 不执行验签）"}`);
    io.stdout(`Payload完整性: ${report.payloadVerified ? "已验证" : "未验证"}`);
    io.stdout(`加密方式: ${report.encryptionMode}`);
    io.stdout(`实例ID: ${report.instanceId}`);
    io.stdout(`创建时间: ${report.createdAt}`);
    io.stdout(`公钥指纹: ${report.keyId}`);
    if (report.signatureVerified) {
      io.stdout(`来源信任: ${report.trusted ? "已通过 --public-key 确认" : "未知（已使用 --allow-untrusted）"}`);
    } else {
      io.stdout(`来源信任: 未验证`);
    }
    if (report.manifest) {
      io.stdout(`Manifest签名: ${report.manifest.signatureStatus}${report.manifest.trusted ? "（已信任）" : "（未确认信任）"}`);
      io.stdout(`数据库类型: ${report.manifest.databaseType}`);
      io.stdout(`备份文件数: ${report.manifest.fileCount}`);
    }
  } else {
    io.stdout(`旧格式: 是（无外层签名验证，已按旧流程校验）`);
    io.stdout(`加密方式: ${report.encryption}`);
    if (report.manifest) {
      io.stdout(`Manifest签名: ${report.manifest.signatureStatus}${report.manifest.trusted ? "（已信任）" : "（未确认信任）"}`);
      io.stdout(`数据库类型: ${report.manifest.databaseType}`);
      io.stdout(`备份文件数: ${report.manifest.fileCount}`);
    }
    if (report.warning) {
      io.stdout(`警告: ${report.warning}`);
    }
  }
  if (report.extracted?.length) {
    io.stdout(`已解压 ${report.extracted.length} 个条目到输出目录`);
  }
}

export type CliIO = {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
};

const defaultIO: CliIO = {
  stdout: line => console.log(line),
  stderr: line => console.error(line),
};

export async function runCli(argv: string[], io: CliIO = defaultIO): Promise<number> {
  try {
    const options = parseArgs(argv);
    const publicKeys = await loadTrustedPublicKeys(options);
    let report: any;
    if (options.command === "inspect") {
      report = await inspectBackup(options, publicKeys);
    } else if (options.command === "verify") {
      if (await isBackupEnvelope(options.filePath)) {
        report = await verifyEnvelopeOuter(options, publicKeys);
      } else {
        report = await verifyLegacy(options, publicKeys);
      }
    } else {
      if (await isBackupEnvelope(options.filePath)) {
        report = await verifyEnvelopeFull(options, publicKeys);
      } else {
        report = await verifyLegacy(options, publicKeys);
      }
    }
    printReport(report, options, io);
    return 0;
  } catch (e: any) {
    const exitCode = e instanceof CliError ? e.exitCode : 1;
    if (exitCode === 0) {
      io.stdout(e.message);
      return 0;
    }
    io.stderr(`错误: ${e?.message || e}`);
    return exitCode;
  }
}

const isDirectRun = (() => {
  try {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch (e) {
    return false;
  }
})();

if (isDirectRun) {
  runCli(process.argv.slice(2)).then(exitCode => {
    process.exitCode = exitCode;
  });
}
