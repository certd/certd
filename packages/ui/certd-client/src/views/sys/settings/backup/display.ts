import dayjs from "dayjs";
import type { DbBackupFileItem } from "./api";

export type TranslateFn = (key: string, named?: Record<string, any>) => string;

export function formatSize(size: any) {
  if (size == null) {
    return "-";
  }
  if (size < 1024) {
    return `${size} B`;
  }
  if (size < 1024 * 1024) {
    return `${(size / 1024).toFixed(2)} KB`;
  }
  if (size < 1024 * 1024 * 1024) {
    return `${(size / 1024 / 1024).toFixed(2)} MB`;
  }
  return `${(size / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatTime(value: any) {
  if (!value) {
    return "-";
  }
  const date = dayjs(value);
  if (!date.isValid()) {
    return String(value);
  }
  return date.format("YYYY-MM-DD HH:mm:ss");
}

export function getEncryptionColor(encryption?: string) {
  if (encryption === "key") {
    return "green";
  }
  if (encryption === "password") {
    return "purple";
  }
  if (encryption === "none") {
    return "orange";
  }
  return "default";
}

export function getEncryptionLabel(t: TranslateFn, encryption?: string) {
  if (encryption === "key") {
    return t("certd.sys.settings.dbBackup.encryptionKey");
  }
  if (encryption === "password") {
    return t("certd.sys.settings.dbBackup.encryptionPassword");
  }
  if (encryption === "none") {
    return t("certd.sys.settings.dbBackup.encryptionPlain");
  }
  return t("certd.sys.settings.dbBackup.encryptionUnknown");
}

export function getBackupSourceColor(source?: string | null) {
  if (source === "pipeline") {
    return "blue";
  }
  if (source === "manual") {
    return "cyan";
  }
  if (source === "prerestore") {
    return "gold";
  }
  return "default";
}

export function getBackupSourceLabel(t: TranslateFn, source?: string | null) {
  if (source === "pipeline") {
    return t("certd.sys.settings.dbBackup.sourcePipeline");
  }
  if (source === "manual") {
    return t("certd.sys.settings.dbBackup.sourceManual");
  }
  if (source === "prerestore") {
    return t("certd.sys.settings.dbBackup.sourcePrerestore");
  }
  return t("certd.sys.settings.dbBackup.sourceUnknown");
}

export function getSignatureSourceColor(source?: string | null) {
  if (source === "local") {
    return "green";
  }
  if (source === "trusted") {
    return "blue";
  }
  return "default";
}

export function getSignatureSourceLabel(t: TranslateFn, source?: string | null) {
  if (source === "local") {
    return t("certd.sys.settings.dbBackup.sourceLocal");
  }
  if (source === "trusted") {
    return t("certd.sys.settings.dbBackup.sourceTrusted");
  }
  return t("certd.sys.settings.dbBackup.sourceUnknown");
}

export function canExportBackup(file: DbBackupFileItem) {
  return file.encryption === "password" || file.encryption === "key";
}
