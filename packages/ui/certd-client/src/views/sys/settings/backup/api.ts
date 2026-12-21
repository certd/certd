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
  pgDumpPath?: string;
  allowPlaintext?: boolean;
};

export type DbBackupDirResult = {
  dir: string;
  resolvedDir: string;
};

export type DbBackupInfo = {
  dbType: "sqlite" | "mysql" | "mariadb" | "postgres";
  pgDumpAvailable: boolean;
  pgDumpPathRequired: boolean;
};

export type DbBackupRunResult = {
  filename: string;
  path: string;
  size: number;
  sha256: string;
  encryption: "none" | "password" | "key";
  encryptionRequested?: "none" | "password" | "key";
  encryptionDowngraded?: boolean;
  encryptionFallbackReason?: string;
  createdAt: string;
  summary?: any;
};

export type DbBackupSchedule = {
  cron: string;
  filePrefix: string;
  withUpload: boolean;
  backupKey: string;
  hasBackupPassword: boolean;
  pgDumpPath: string;
  retainDays: number;
  maxBackupCount: number;
};

export type DbBackupScheduleSaveRequest = {
  cron: string;
  filePrefix: string;
  withUpload: boolean;
  backupPassword?: string;
  clearBackupPassword?: boolean;
  backupKey?: string;
  pgDumpPath?: string;
  retainDays: number;
  maxBackupCount: number;
  verifyToken: string;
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

export type DbBackupInstanceCheck = {
  status: "same" | "different" | "key_changed" | "unknown";
  currentInstanceId?: string;
  backupInstanceId?: string;
  currentKeyId?: string;
  backupKeyId?: string;
  requiresConfirmation: boolean;
};

export type DbBackupPreviewResult = {
  needCredential?: boolean;
  encryption?: "plain" | "password" | "key";
  manifest?: any;
  databaseFile?: string | null;
  filenameModified?: boolean;
  signature?: DbBackupSignatureState;
  signatureSource?: "local" | "trusted" | "unknown";
  instanceCheck?: DbBackupInstanceCheck;
};

export type DbBackupSigningKeyInfo = {
  keyId: string;
  signer: string;
  publicKeyPem: string;
  source: "local" | "imported";
  remark?: string;
  usage?: "signature" | "encryption";
  createTime?: string;
};

export type DbBackupSigningKeysResult = {
  local: DbBackupSigningKeyInfo | null;
  imported: DbBackupSigningKeyInfo[];
  encryption: DbBackupSigningKeyInfo[];
};

export async function GetDbBackupDir(): Promise<DbBackupDirResult> {
  return await request({
    url: `${apiPrefix}/dir/get`,
    method: "post",
    data: {},
    showErrorNotify: false,
  });
}

export async function SaveDbBackupDir(data: { dir: string; verifyToken: string }): Promise<DbBackupDirResult> {
  return await request({
    url: `${apiPrefix}/dir/save`,
    method: "post",
    data,
    showErrorNotify: false,
  });
}

export async function GetDbBackupInfo(): Promise<DbBackupInfo> {
  return await request({
    url: `${apiPrefix}/info`,
    method: "post",
    data: {},
    showErrorNotify: false,
  });
}

export async function ListDbBackupFiles(dir: string): Promise<DbBackupListResult> {
  return await request({
    url: `${apiPrefix}/list`,
    method: "post",
    data: { dir },
    showErrorNotify: false,
  });
}

export async function RunDbBackup(data: DbBackupRunOptions): Promise<DbBackupRunResult> {
  return await request({
    url: `${apiPrefix}/run`,
    method: "post",
    data,
    timeout: 30 * 60 * 1000,
    showErrorNotify: false,
  });
}

export async function PreviewDbBackup(data: DbBackupCredential): Promise<DbBackupPreviewResult> {
  return await request({
    url: `${apiPrefix}/preview`,
    method: "post",
    data,
    timeout: 10 * 60 * 1000,
    showErrorNotify: false,
  });
}

export async function RestoreDbBackup(data: DbBackupCredential & { verifyToken: string; pgDumpPath?: string; overwriteUploads?: boolean; acceptInstanceMismatchRisk?: boolean }): Promise<any> {
  return await request({
    url: `${apiPrefix}/restore`,
    method: "post",
    data,
    timeout: 30 * 60 * 1000,
    showErrorNotify: false,
  });
}

export async function GetDbBackupSigningKeys(): Promise<DbBackupSigningKeysResult> {
  return await request({
    url: `${apiPrefix}/signingKey/get`,
    method: "post",
    data: {},
    showErrorNotify: false,
  });
}

export async function RecordDbBackupEncryptionKey(data: { publicKey: string; remark?: string }): Promise<DbBackupSigningKeysResult & { recordedKey: DbBackupSigningKeyInfo }> {
  return await request({
    url: `${apiPrefix}/signingKey/recordEncryption`,
    method: "post",
    data,
    showErrorNotify: false,
  });
}

export async function ImportDbBackupSigningKey(data: { publicKey: string; remark?: string; verifyToken: string }): Promise<DbBackupSigningKeysResult & { importedKey: DbBackupSigningKeyInfo }> {
  return await request({
    url: `${apiPrefix}/signingKey/import`,
    method: "post",
    data,
    showErrorNotify: false,
  });
}

export async function DeleteDbBackupSigningKey(data: { keyId: string; verifyToken: string }): Promise<DbBackupSigningKeysResult> {
  return await request({
    url: `${apiPrefix}/signingKey/delete`,
    method: "post",
    data,
    showErrorNotify: false,
  });
}

export async function UpdateDbBackupSigningKeyRemark(data: { keyId: string; remark: string; verifyToken: string }): Promise<DbBackupSigningKeysResult & { updatedKey: DbBackupSigningKeyInfo }> {
  return await request({
    url: `${apiPrefix}/signingKey/update`,
    method: "post",
    data,
    showErrorNotify: false,
  });
}

export async function DeleteDbBackupFile(data: { dir?: string; filename: string; verifyToken: string }): Promise<{ filename: string }> {
  return await request({
    url: `${apiPrefix}/delete`,
    method: "post",
    data,
    showErrorNotify: false,
  });
}

export async function DownloadDbBackupFile(data: { dir?: string; filename: string; verifyToken: string }): Promise<any> {
  return await request({
    url: `${apiPrefix}/download`,
    method: "post",
    data,
    responseType: "blob",
    timeout: 30 * 60 * 1000,
    showErrorNotify: false,
  });
}

export async function GetDbBackupSchedule(): Promise<DbBackupSchedule> {
  return await request({
    url: `${apiPrefix}/schedule/get`,
    method: "post",
    data: {},
    showErrorNotify: false,
  });
}

export async function SaveDbBackupSchedule(data: DbBackupScheduleSaveRequest): Promise<DbBackupSchedule> {
  return await request({
    url: `${apiPrefix}/schedule/save`,
    method: "post",
    data,
    showErrorNotify: false,
  });
}
