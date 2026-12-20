import { request } from "/@/api/service";

const apiPrefix = "/sys/settings/db-backup";

export type DbBackupFileItem = {
  name: string;
  size: number;
  mtime: string;
  encryption?: "none" | "password" | "key" | "unknown";
  filenameModified?: boolean;
  source?: "local" | "trusted" | "unknown";
  backupSource?: "pipeline" | "manual" | "prerestore" | null;
};

export type DbBackupListResult = {
  dir: string;
  resolvedDir: string;
  exists: boolean;
  files: DbBackupFileItem[];
};

export type DbBackupRunOptions = {
  dir?: string;
  filePrefix?: string;
  withUpload?: boolean;
  backupPassword?: string;
  backupKey?: string;
  retainDays?: number;
  pgDumpPath?: string;
  allowMysqlEngineCheckFailure?: boolean;
  allowPlaintext?: boolean;
  verifyToken?: string;
};

export type DbBackupRunResult = {
  filename: string;
  path: string;
  size: number;
  sha256: string;
  encryption: "none" | "password" | "key";
  createdAt: string;
  summary?: any;
};

export type DbBackupCredential = {
  dir?: string;
  filename: string;
  password?: string;
  privateKey?: string;
  privateKeyPassphrase?: string;
};

export type DbBackupSignatureState = {
  status: "valid" | "invalid" | "untrusted" | "unsigned";
  verified: boolean;
  signer?: string;
  keyId?: string;
  instanceId?: string;
  publicKeyPem?: string;
  reason?: string;
};

export type DbBackupPreviewResult = {
  needCredential?: boolean;
  encryption?: "plain" | "password" | "key";
  manifest?: any;
  databaseFile?: string | null;
  filenameModified?: boolean;
  signature?: DbBackupSignatureState;
  signatureSource?: "local" | "trusted" | "unknown";
};

export type DbBackupSigningKeyInfo = {
  keyId: string;
  signer: string;
  publicKeyPem: string;
  source: "local" | "imported";
  remark?: string;
};

export type DbBackupSigningKeysResult = {
  local: DbBackupSigningKeyInfo | null;
  imported: DbBackupSigningKeyInfo[];
};

export async function ListDbBackupFiles(dir: string): Promise<DbBackupListResult> {
  return await request({
    url: `${apiPrefix}/list`,
    method: "post",
    data: { dir },
  });
}

export async function RunDbBackup(data: DbBackupRunOptions): Promise<DbBackupRunResult> {
  return await request({
    url: `${apiPrefix}/run`,
    method: "post",
    data,
    timeout: 30 * 60 * 1000,
  });
}

export async function PreviewDbBackup(data: DbBackupCredential): Promise<DbBackupPreviewResult> {
  return await request({
    url: `${apiPrefix}/preview`,
    method: "post",
    data,
    timeout: 10 * 60 * 1000,
  });
}

export async function RestoreDbBackup(data: DbBackupCredential & { verifyToken: string; pgDumpPath?: string; overwriteUploads?: boolean }): Promise<any> {
  return await request({
    url: `${apiPrefix}/restore`,
    method: "post",
    data,
    timeout: 30 * 60 * 1000,
  });
}

export async function GetDbBackupSigningKeys(): Promise<DbBackupSigningKeysResult> {
  return await request({
    url: `${apiPrefix}/signingKey/get`,
    method: "post",
    data: {},
  });
}

export async function ImportDbBackupSigningKey(data: { publicKey: string; remark?: string; verifyToken: string }): Promise<DbBackupSigningKeysResult & { importedKey: DbBackupSigningKeyInfo }> {
  return await request({
    url: `${apiPrefix}/signingKey/import`,
    method: "post",
    data,
  });
}

export async function DeleteDbBackupSigningKey(data: { keyId: string; verifyToken: string }): Promise<DbBackupSigningKeysResult> {
  return await request({
    url: `${apiPrefix}/signingKey/delete`,
    method: "post",
    data,
  });
}

export async function UpdateDbBackupSigningKeyRemark(data: { keyId: string; remark: string; verifyToken: string }): Promise<DbBackupSigningKeysResult & { updatedKey: DbBackupSigningKeyInfo }> {
  return await request({
    url: `${apiPrefix}/signingKey/update`,
    method: "post",
    data,
  });
}

export async function DeleteDbBackupFile(data: { dir?: string; filename: string; verifyToken: string }): Promise<{ filename: string }> {
  return await request({
    url: `${apiPrefix}/delete`,
    method: "post",
    data,
  });
}

export async function DownloadDbBackupFile(data: { dir?: string; filename: string }): Promise<any> {
  return await request({
    url: `${apiPrefix}/download`,
    method: "post",
    data,
    responseType: "blob",
    timeout: 30 * 60 * 1000,
  });
}
