import { request } from "/@/api/service";

const apiPrefix = "/sys/settings/db-backup";

export type DbBackupFileItem = {
  name: string;
  size: number;
  mtime: string;
  encryption?: "none" | "password" | "key" | "unknown";
  filenameModified?: boolean;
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

export type DbBackupPreviewResult = {
  needCredential?: boolean;
  encryption?: "plain" | "password" | "key";
  manifest?: any;
  databaseFile?: string | null;
  filenameModified?: boolean;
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
