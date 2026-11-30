import { compute, CreateCrudOptionsProps, CreateCrudOptionsRet, dict, UserPageQuery, UserPageRes } from "@fast-crud/fast-crud";
import { Tag } from "ant-design-vue";
import dayjs from "dayjs";
import { useI18n } from "/src/locales";
import { localCaApi } from "./api";

function formatTime(value: any) {
  if (!value) {
    return "-";
  }
  return dayjs(Number(value) || value).format("YYYY-MM-DD HH:mm:ss");
}

function certStatusKey(item: any) {
  if (item.status === "revoked") {
    return "revoked";
  }
  if (item.status !== "inactive" && item.expiresTime && Number(item.expiresTime) <= Date.now()) {
    return "expired";
  }
  if (item.status === "inactive") {
    return "inactive";
  }
  return "active";
}

export default function ({ context }: CreateCrudOptionsProps): CreateCrudOptionsRet {
  const { t } = useI18n();
  const caIdRef = context.caIdRef;

  const pageRequest = async (query: UserPageQuery): Promise<UserPageRes> => {
    const caId = caIdRef.value;
    if (!caId) {
      return { records: [], total: 0, currentPage: 1, pageSize: 20 };
    }
    let records = ((await localCaApi.ListCerts(caId)) || []).map((item: any) => ({
      ...item,
      rowKey: `${item.type}-${item.id}`,
      statusKey: certStatusKey(item),
    }));
    const keyword = String(query.query?.keyword || "")
      .trim()
      .toLowerCase();
    if (keyword) {
      records = records.filter((item: any) => {
        const fields = [item.domain, item.domains, item.serialNumber, item.caName, item.fromType];
        return fields.some(field =>
          String(field || "")
            .toLowerCase()
            .includes(keyword)
        );
      });
    }
    const statusKey = String(query.query?.statusKey || "");
    if (statusKey) {
      records = records.filter((item: any) => item.statusKey === statusKey);
    }
    const type = String(query.query?.type || "");
    if (type) {
      records = records.filter((item: any) => item.type === type);
    }
    const currentPage = query.page?.currentPage || 1;
    const pageSize = query.page?.pageSize || 20;
    const start = (currentPage - 1) * pageSize;
    return {
      records: records.slice(start, start + pageSize),
      total: records.length,
      currentPage,
      pageSize,
    };
  };

  return {
    crudOptions: {
      settings: { plugins: { rowSelection: { enabled: false } } },
      request: { pageRequest },
      toolbar: { show: false },
      search: { show: true },
      pagination: { show: true, pageSize: 20, pageSizeOptions: ["20", "50", "100"] },
      table: { rowKey: "rowKey" },
      rowHandle: {
        title: t("certd.localCa.certActions"),
        width: 170,
        fixed: "right",
        buttons: {
          view: { show: false },
          copy: { show: false },
          edit: { show: false },
          remove: { show: false },
          detail: {
            type: "link",
            text: t("certd.localCa.certView"),
            click: async ({ row }) => {
              await context.openDetail(row);
            },
          },
          revoke: {
            type: "link",
            text: t("certd.localCa.revoke"),
            danger: true,
            show: compute(({ row }) => row.type !== "ca" && row.statusKey !== "revoked"),
            click: async ({ row }) => {
              await context.revokeCert(row);
            },
          },
        },
      },
      columns: {
        keyword: {
          title: t("certd.localCa.certKeyword"),
          type: "text",
          form: { show: false },
          search: { show: true, col: { span: 8 }, component: { placeholder: t("certd.localCa.certKeywordPlaceholder") } },
          column: { show: false },
        },
        statusKey: {
          title: t("certd.localCa.certStatus"),
          type: "dict-select",
          dict: dict({
            data: [
              { label: t("certd.localCa.certStatusActive"), value: "active", color: "green" },
              { label: t("certd.localCa.certStatusExpired"), value: "expired", color: "orange" },
              { label: t("certd.localCa.certStatusInactive"), value: "inactive", color: "orange" },
              { label: t("certd.localCa.certStatusRevoked"), value: "revoked", color: "red" },
            ],
          }),
          form: { show: false },
          search: { show: true, col: { span: 6 } },
          column: {
            width: 110,
            cellRender({ row }) {
              const map: Record<string, { color: string; label: string }> = {
                active: { color: "green", label: t("certd.localCa.certStatusActive") },
                expired: { color: "orange", label: t("certd.localCa.certStatusExpired") },
                inactive: { color: "orange", label: t("certd.localCa.certStatusInactive") },
                revoked: { color: "red", label: t("certd.localCa.certStatusRevoked") },
              };
              const item = map[row.statusKey] || map.active;
              return <Tag color={item.color}>{item.label}</Tag>;
            },
          },
        },
        type: {
          title: t("certd.localCa.certType"),
          type: "dict-select",
          dict: dict({
            data: [
              { label: t("certd.localCa.certTypeLeaf"), value: "leaf", color: "green" },
              { label: t("certd.localCa.certTypeCa"), value: "ca", color: "blue" },
            ],
          }),
          form: { show: false },
          search: { show: true, col: { span: 6 } },
          column: {
            width: 100,
            cellRender({ value }) {
              return <Tag color={value === "ca" ? "blue" : "green"}>{value === "ca" ? t("certd.localCa.certTypeCa") : t("certd.localCa.certTypeLeaf")}</Tag>;
            },
          },
        },
        domains: {
          title: t("certd.localCa.certDomain"),
          type: "text",
          column: {
            width: 300,
            ellipsis: true,
            cellRender({ row }) {
              return row.domains || row.domain || "-";
            },
          },
        },
        caName: {
          title: t("certd.localCa.certIssuedBy"),
          type: "text",
          column: { width: 170, ellipsis: true, cellRender: ({ value }) => value || "-" },
        },
        serialNumber: {
          title: t("certd.localCa.certSerial"),
          type: "text",
          column: {
            width: 240,
            ellipsis: true,
            cellRender({ value }) {
              return value ? <fs-copyable modelValue={value} /> : "-";
            },
          },
        },
        fromType: {
          title: t("certd.localCa.certIssueMethod"),
          type: "text",
          column: {
            width: 110,
            cellRender({ row }) {
              if (row.type === "ca") {
                return "-";
              }
              return <Tag color={row.fromType === "acme" ? "geekblue" : "cyan"}>{row.fromType === "acme" ? t("certd.localCa.certIssueAcme") : t("certd.localCa.certIssueDirect")}</Tag>;
            },
          },
        },
        applyTime: {
          title: t("certd.localCa.certApplyTime"),
          type: "datetime",
          column: { width: 170, cellRender: ({ value }) => formatTime(value) },
        },
        expiresTime: {
          title: t("certd.localCa.certExpires"),
          type: "datetime",
          column: { width: 170, cellRender: ({ value }) => formatTime(value) },
        },
      },
    },
  };
}
