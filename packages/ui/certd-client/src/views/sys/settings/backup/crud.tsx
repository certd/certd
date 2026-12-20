import { compute, CreateCrudOptionsProps, CreateCrudOptionsRet, dict, UserPageQuery, UserPageRes } from "@fast-crud/fast-crud";
import { Tag } from "ant-design-vue";
import { useI18n } from "/src/locales";
import type { DbBackupFileItem } from "./api";
import { canExportBackup, formatSize, formatTime, getBackupSourceColor, getBackupSourceLabel, getEncryptionColor, getEncryptionLabel, getSignatureSourceColor, getSignatureSourceLabel } from "./display";

export default function ({ context }: CreateCrudOptionsProps): CreateCrudOptionsRet {
  const { t } = useI18n();

  async function pageRequest(query: UserPageQuery): Promise<UserPageRes> {
    let records: DbBackupFileItem[] = [...context.getFiles()];
    const keyword = String(query.query?.keyword || "")
      .trim()
      .toLowerCase();
    if (keyword) {
      records = records.filter(item =>
        String(item.name || "")
          .toLowerCase()
          .includes(keyword)
      );
    }
    const encryption = String(query.query?.encryption || "");
    if (encryption) {
      records = records.filter(item => (item.encryption || "unknown") === encryption);
    }
    const backupSource = String(query.query?.backupSource || "");
    if (backupSource) {
      records = records.filter(item => (item.backupSource || "unknown") === backupSource);
    }
    const signatureSource = String(query.query?.source || "");
    if (signatureSource) {
      records = records.filter(item => (item.source || "unknown") === signatureSource);
    }
    const pageRaw: any = query.page || {};
    const pageSizeRaw = Number(pageRaw.limit ?? pageRaw.pageSize ?? 20);
    const pageSize = Number.isFinite(pageSizeRaw) && pageSizeRaw > 0 ? Math.trunc(pageSizeRaw) : 20;
    const fallbackOffset = (Math.max(1, Number(pageRaw.currentPage) || 1) - 1) * pageSize;
    const offsetRaw = Number(pageRaw.offset ?? fallbackOffset);
    const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.trunc(offsetRaw) : 0;
    const currentPage = Math.floor(offset / pageSize) + 1;
    return {
      records: records.slice(offset, offset + pageSize),
      total: records.length,
      currentPage,
      pageSize,
      limit: pageSize,
      offset,
    };
  }

  return {
    crudOptions: {
      settings: { plugins: { rowSelection: { enabled: false } } },
      request: { pageRequest },
      toolbar: { show: false },
      actionbar: { show: false },
      search: { show: true },
      pagination: { show: true, pageSize: 20, pageSizeOptions: ["10", "20", "50", "100"] },
      table: { rowKey: "name", size: "middle", scroll: { x: "100%" }, rowSelection: null as any },
      rowHandle: {
        title: t("certd.sys.settings.dbBackup.fileAction"),
        width: 110,
        buttons: {
          view: { show: false },
          edit: { show: false },
          remove: { show: false },
          copy: { show: false },
          preview: {
            order: 1,
            type: "link",
            text: null,
            icon: "ion:eye-outline",
            tooltip: { title: t("certd.sys.settings.dbBackup.openPreview") },
            click: async ({ row }: any) => {
              await context.openRestore(row);
            },
          },
          exportFile: {
            order: 2,
            type: "link",
            text: null,
            icon: "ion:download-outline",
            tooltip: { title: t("certd.sys.settings.dbBackup.exportEncrypted") },
            show: compute(({ row }: any) => canExportBackup(row)),
            click: async ({ row }: any) => {
              await context.exportFile(row);
            },
          },
          removeFile: {
            order: 3,
            type: "link",
            danger: true,
            text: null,
            icon: "ion:trash-outline",
            tooltip: { title: t("certd.sys.settings.dbBackup.deleteFile") },
            click: async ({ row }: any) => {
              await context.deleteFile(row);
            },
          },
        },
      },
      columns: {
        __blank__: {
          title: "",
          type: "text",
          form: { show: false },
          search: { show: false },
          column: { show: false },
        },
        keyword: {
          title: t("certd.sys.settings.dbBackup.fileName"),
          type: "text",
          form: { show: false },
          search: {
            show: true,
            col: { span: 6 },
            component: { placeholder: t("certd.sys.settings.dbBackup.fileName") },
          },
          column: { show: false },
        },
        name: {
          title: t("certd.sys.settings.dbBackup.fileName"),
          type: "text",
          search: { show: false },
          column: {
            width: 220,
            ellipsis: true,
            cellRender({ row }: any) {
              return (
                <div class="db-backup-file-cell" title={row.name}>
                  <span class="db-backup-file-title">{row.name}</span>
                  {row.filenameModified ? (
                    <Tag class="db-backup-modified-tag" color="warning">
                      {t("certd.sys.settings.dbBackup.filenameModifiedHint")}
                    </Tag>
                  ) : null}
                </div>
              );
            },
          },
        },
        encryption: {
          title: t("certd.sys.settings.dbBackup.encryption"),
          type: "dict-select",
          dict: dict({
            data: [
              { label: t("certd.sys.settings.dbBackup.encryptionKey"), value: "key", color: "green" },
              { label: t("certd.sys.settings.dbBackup.encryptionPassword"), value: "password", color: "purple" },
              { label: t("certd.sys.settings.dbBackup.encryptionPlain"), value: "none", color: "orange" },
              { label: t("certd.sys.settings.dbBackup.encryptionUnknown"), value: "unknown", color: "default" },
            ],
          }),
          search: { show: true, col: { span: 6 } },
          column: {
            width: 105,
            cellRender({ row }: any) {
              const encryption = row.encryption || "unknown";
              return <Tag color={getEncryptionColor(encryption)}>{getEncryptionLabel(t, encryption)}</Tag>;
            },
          },
        },
        backupSource: {
          title: t("certd.sys.settings.dbBackup.backupSource"),
          type: "dict-select",
          dict: dict({
            data: [
              { label: t("certd.sys.settings.dbBackup.sourcePipeline"), value: "pipeline", color: "blue" },
              { label: t("certd.sys.settings.dbBackup.sourceManual"), value: "manual", color: "cyan" },
              { label: t("certd.sys.settings.dbBackup.sourcePrerestore"), value: "prerestore", color: "gold" },
              { label: t("certd.sys.settings.dbBackup.sourceUnknown"), value: "unknown", color: "default" },
            ],
          }),
          search: { show: true, col: { span: 6 } },
          column: {
            width: 90,
            cellRender({ row }: any) {
              const source = row.backupSource || "unknown";
              return <Tag color={getBackupSourceColor(source)}>{getBackupSourceLabel(t, source)}</Tag>;
            },
          },
        },
        source: {
          title: t("certd.sys.settings.dbBackup.signatureSource"),
          type: "dict-select",
          dict: dict({
            data: [
              { label: t("certd.sys.settings.dbBackup.sourceLocal"), value: "local", color: "green" },
              { label: t("certd.sys.settings.dbBackup.sourceTrusted"), value: "trusted", color: "blue" },
              { label: t("certd.sys.settings.dbBackup.sourceUnknown"), value: "unknown", color: "default" },
            ],
          }),
          search: { show: true, col: { span: 6 } },
          column: {
            width: 75,
            cellRender({ row }: any) {
              const source = row.source || "unknown";
              return <Tag color={getSignatureSourceColor(source)}>{getSignatureSourceLabel(t, source)}</Tag>;
            },
          },
        },
        size: {
          title: t("certd.sys.settings.dbBackup.fileSize"),
          type: "text",
          search: { show: false },
          column: {
            width: 75,
            cellRender({ row }: any) {
              return <span>{formatSize(row.size)}</span>;
            },
          },
        },
        mtime: {
          title: t("certd.sys.settings.dbBackup.fileMtime"),
          type: "text",
          search: { show: false },
          column: {
            width: 135,
            cellRender({ row }: any) {
              return <span>{formatTime(row.mtime)}</span>;
            },
          },
        },
      },
    },
  };
}
