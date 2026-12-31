import { request } from "/@/api/service";

const apiPrefix = "/sys/settings/db-backup";

export type DbBackupEncryption = "none" | "password" | "key" | "unknown";

export type DbBackupFileItem = {
  name: string;
  size: number;
  mtime: string;
  encryption?: DbBackupEncryption;
  filenameModified?: boolean;
  source?: "local" | "trusted" | "unknown" | "encrypted";
  backupSource?: "timer" | "manual" | "prerestore" | null;
  taskId?: string;
  status?: "running" | "completed" | "failed";
  error?: string;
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
};

export type DbBackupInfo = {
  dbType: "sqlite" | "mysql" | "mariadb" | "postgres";
};

export type DbBackupCredentialOptions = {
  password?: string;
  privateKey?: string;
  privateKeyPassphrase?: string;
};

export type DbBackupPreviewOptions = DbBackupCredentialOptions & {
  dir?: string;
  filename: string;
};

export type DbBackupRestoreOptions = DbBackupCredentialOptions & {
  dir?: string;
  filename: string;
  overwriteUploads?: boolean;
  acceptInstanceMismatchRisk?: boolean;
  verifyToken: string;
};

export type DbBackupRestoreTask = { taskId: string } & ({ status: "running" } | { status: "completed"; message: string } | { status: "failed"; error: string });

export type DbBackupTask = {
  taskId: string;
  name: string;
  status: "running" | "completed" | "failed";
  mtime: string;
  size: number;
  filename?: string;
  encryption?: "none" | "password" | "key";
  error?: string;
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
  createTime?: string;
};

export type DbBackupSigningKeysResult = {
  local: DbBackupSigningKeyInfo | null;
  imported: DbBackupSigningKeyInfo[];
};

export type DbBackupEncryption = "none" | "password" | "key";

export type DbBackupRemote = {
  type: "alioss" | "s3" | "qiniuoss" | "tencentcos" | "sftp";
  accessId: number | null;
  dir: string;
  maxBackupCount?: number | null;
};

export type DbBackupSchedule = {
  backupDir: string;
  resolvedDir: string;
  cron: string;
  filePrefix: string;
  withUpload: boolean;
  encryption: DbBackupEncryption;
  backupKey: string;
  hasBackupPassword: boolean;
  backupPasswordInvalid?: boolean;
  retainDays: number;
  maxBackupCount: number;
  remote: DbBackupRemote | null;
};

export type DbBackupScheduleSaveRequest = {
  backupDir: string;
  cron: string;
  filePrefix: string;
  withUpload: boolean;
  encryption: DbBackupEncryption;
  backupPassword?: string;
  backupKey?: string;
  retainDays: number;
  maxBackupCount: number;
  remote: DbBackupRemote | null;
  verifyToken: string;
};

export async function GetDbBackupInfo(): Promise<DbBackupInfo> {
  return await request({ url: `${apiPrefix}/info`, method: "post", data: {}, showErrorNotify: false });
}

export async function ListDbBackupFiles(dir: string): Promise<DbBackupListResult> {
  return await request({ url: `${apiPrefix}/list`, method: "post", data: { dir }, showErrorNotify: false });
}

export async function DownloadDbBackupFile(data: { dir?: string; filename: string }): Promise<{ data: Blob }> {
  return await request({
    url: `${apiPrefix}/download`,
    method: "get",
    params: data,
    responseType: "blob",
    timeout: 30 * 60 * 1000,
    showErrorNotify: false,
  });
}

export async function ImportDbBackupFile(file: File, verifyToken: string): Promise<{ dir: string; filename: string }> {
  return await request({
    url: `${apiPrefix}/import`,
    method: "post",
    params: { filename: file.name },
    data: file,
    headers: {
      "Content-Type": "application/octet-stream",
      "x-verify-token": verifyToken,
    },
    timeout: 30 * 60 * 1000,
    showErrorNotify: false,
  });
}

export async function RunDbBackup(data: DbBackupRunOptions): Promise<DbBackupTask> {
  return await request({
    url: `${apiPrefix}/run`,
    method: "post",
    data,
    showErrorNotify: false,
  });
}

export async function PreviewDbBackup(data: DbBackupPreviewOptions): Promise<DbBackupPreviewResult> {
  return await request({
    url: `${apiPrefix}/preview`,
    method: "post",
    data,
    timeout: 10 * 60 * 1000,
    showErrorNotify: false,
  });
}

export async function RestoreDbBackup(data: DbBackupRestoreOptions): Promise<DbBackupRestoreTask> {
  return await request({
    url: `${apiPrefix}/restore`,
    method: "post",
    data,
    showErrorNotify: false,
  });
}

export async function GetDbRestoreTask(taskId: string): Promise<DbBackupRestoreTask | null> {
  return await request({ url: `${apiPrefix}/restore/task`, method: "post", data: { taskId }, showErrorNotify: false });
}

export async function GetDbRestoreStatus(): Promise<{ running: boolean }> {
  return await request({ url: "/basic/settings/restoreStatus", method: "post", timeout: 5000, showErrorNotify: false });
}

export async function DeleteDbBackupFile(data: { dir?: string; filename: string; verifyToken: string }): Promise<{ filename: string }> {
  return await request({ url: `${apiPrefix}/delete`, method: "post", data, showErrorNotify: false });
}

export async function GetDbBackupSchedule(): Promise<DbBackupSchedule> {
  return await request({ url: `${apiPrefix}/schedule/get`, method: "post", data: {}, showErrorNotify: false });
}

export async function SaveDbBackupSchedule(data: DbBackupScheduleSaveRequest): Promise<DbBackupSchedule> {
  return await request({ url: `${apiPrefix}/schedule/save`, method: "post", data, showErrorNotify: false });
}

export async function GetDbBackupSigningKeys(): Promise<DbBackupSigningKeysResult> {
  return await request({ url: `${apiPrefix}/signingKey/get`, method: "post", data: {}, showErrorNotify: false });
}

export async function ImportDbBackupSigningKey(data: { publicKey: string; remark?: string; verifyToken: string }): Promise<DbBackupSigningKeysResult & { importedKey: DbBackupSigningKeyInfo }> {
  return await request({ url: `${apiPrefix}/signingKey/import`, method: "post", data, showErrorNotify: false });
}

export async function DeleteDbBackupSigningKey(data: { keyId: string; verifyToken: string }): Promise<DbBackupSigningKeysResult> {
  return await request({ url: `${apiPrefix}/signingKey/delete`, method: "post", data, showErrorNotify: false });
}

export async function UpdateDbBackupSigningKeyRemark(data: { keyId: string; remark: string; verifyToken: string }): Promise<DbBackupSigningKeysResult & { updatedKey: DbBackupSigningKeyInfo }> {
  return await request({ url: `${apiPrefix}/signingKey/update`, method: "post", data, showErrorNotify: false });
}
