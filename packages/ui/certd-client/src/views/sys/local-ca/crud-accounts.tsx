import { compute, CreateCrudOptionsProps, CreateCrudOptionsRet, dict, UserPageQuery, UserPageRes } from "@fast-crud/fast-crud";
import { Modal, notification } from "ant-design-vue";
import dayjs from "dayjs";
import { ref } from "vue";
import { useI18n } from "/src/locales";
import { request } from "/@/api/service";
import { useModal } from "/@/use/use-modal";
import CertView from "/@/views/certd/pipeline/cert-view.vue";
import { getSecretAccessToken } from "/@/views/certd/access/api";
import { localCaApi } from "./api";
import { useStepUp } from "/@/use/use-step-up";

export default function ({ crudExpose, context }: CreateCrudOptionsProps): CreateCrudOptionsRet {
  const { t } = useI18n();
  const model = useModal();
  const { openStepUp } = useStepUp();
  const caIdRef = context.caIdRef;
  const users = ref<any[]>([]);
  const projects = ref<any[]>([]);
  let metaLoaded = false;

  function formatTime(value: any) {
    if (!value) {
      return "-";
    }
    return dayjs(Number(value) || value).format("YYYY-MM-DD HH:mm:ss");
  }

  function ownerLabel(record: any) {
    if (record.projectId) {
      const project = projects.value.find(p => Number(p.id) === Number(record.projectId));
      const projectName = project ? project.name : `#${record.projectId}`;
      if (Number(record.userId) > 0) {
        const user = users.value.find(u => Number(u.id) === Number(record.userId));
        const userName = user ? user.nickName || user.username : `#${record.userId}`;
        return `${userName} / ${projectName}`;
      }
      return `${t("certd.localCa.grantModeProject")}: ${projectName}`;
    }
    if (!(Number(record.userId) > 0)) {
      return t("certd.localCa.systemLevelTag");
    }
    const user = users.value.find(u => Number(u.id) === Number(record.userId));
    return user ? user.nickName || user.username : `#${record.userId}`;
  }

  async function loadMeta() {
    if (metaLoaded) {
      return;
    }
    metaLoaded = true;
    try {
      users.value = (await request({ url: "/sys/authority/user/getSimpleUsers", method: "POST" })) || [];
    } catch {
      users.value = [];
    }
    try {
      const res: any = await request({ url: "/sys/enterprise/project/page", method: "post", data: { page: { current: 1, size: 1000 } } });
      projects.value = res?.records || [];
    } catch {
      projects.value = [];
    }
  }

  const pageRequest = async (query: UserPageQuery): Promise<UserPageRes> => {
    const caId = caIdRef.value;
    if (!caId) {
      return { records: [], total: 0, currentPage: 1, pageSize: 20 };
    }
    await loadMeta();
    let records = ((await localCaApi.ListAcmeAccounts(caId)) || []).map((item: any) => {
      let statusKey = item.status === "valid" ? "valid" : "deactivated";
      if (item.eabRevoked) {
        statusKey = "risk";
      }
      return { ...item, statusKey };
    });
    const keyword = String(query.query?.keyword || "")
      .trim()
      .toLowerCase();
    if (keyword) {
      records = records.filter((item: any) => {
        const fields = [item.id, item.eabName, item.eabKid, item.contact, ownerLabel(item)];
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
    return { records, total: records.length, currentPage: query.page?.currentPage || 1, pageSize: records.length || 20 };
  };

  async function viewEab(row: any) {
    const eabs = (await localCaApi.ListEab(caIdRef.value)) || [];
    const eab = eabs.find((item: any) => item.id === row.eabId);
    if (!eab) {
      notification.warning({ message: t("certd.localCa.eabNotFound") });
      return;
    }
    const domains = (() => {
      try {
        const arr = typeof eab.allowedDomains === "string" ? JSON.parse(eab.allowedDomains) : eab.allowedDomains;
        return Array.isArray(arr) && arr.length ? arr.join(", ") : t("certd.localCa.eabInheritCa");
      } catch {
        return t("certd.localCa.eabInheritCa");
      }
    })();
    model.success({
      title: `${t("certd.localCa.eabViewTitle")} - ${eab.name}`,
      maskClosable: true,
      okText: t("certd.common.close"),
      width: 640,
      zIndex: 1300,
      content: () => (
        <a-descriptions bordered column={1} size="small">
          <a-descriptions-item label="KID">{eab.kid}</a-descriptions-item>
          <a-descriptions-item label={t("certd.localCa.eabType")}>{eab.privileged ? t("certd.localCa.eabTypePrivileged") : t("certd.localCa.eabTypeNormal")}</a-descriptions-item>
          <a-descriptions-item label={t("certd.localCa.eabModeColumn")}>
            <a-tag color={eab.mode === "local" ? "blue" : "default"}>{eab.mode === "local" ? t("certd.localCa.eabModeTagLocal") : t("certd.localCa.eabModeTagStandard")}</a-tag>
          </a-descriptions-item>
          <a-descriptions-item label={t("certd.localCa.fields.disabled")}>{eab.disabled ? t("common.disabled") : t("common.enabled")}</a-descriptions-item>
          <a-descriptions-item label={t("certd.localCa.eabLeakStatus")}>
            {eab.revoked ? <a-tag color="red">{t("certd.localCa.eabLeaked")}</a-tag> : <a-tag color="green">{t("certd.localCa.eabLeakNormal")}</a-tag>}
          </a-descriptions-item>
          <a-descriptions-item label={t("certd.localCa.eabAllowedDomains")}>{domains}</a-descriptions-item>
          <a-descriptions-item label={t("certd.localCa.eabUses")}>{`${eab.usedCount || 0} / ${eab.maxUses || "∞"}`}</a-descriptions-item>
          <a-descriptions-item label={t("certd.localCa.eabExpires")}>{formatTime(eab.expiresTime)}</a-descriptions-item>
          <a-descriptions-item label={t("certd.localCa.fields.remark")}>{eab.remark || "-"}</a-descriptions-item>
        </a-descriptions>
      ),
    });
  }

  function orderStatus(status: string) {
    const map: Record<string, string> = {
      pending: t("certd.localCa.orderStatusPending"),
      ready: t("certd.localCa.orderStatusReady"),
      processing: t("certd.localCa.orderStatusProcessing"),
      valid: t("certd.localCa.orderStatusValid"),
      invalid: t("certd.localCa.orderStatusInvalid"),
    };
    return map[status] || status;
  }

  function orderColor(status: string) {
    if (status === "valid") {
      return "green";
    }
    if (status === "invalid") {
      return "red";
    }
    if (status === "ready") {
      return "blue";
    }
    return "orange";
  }

  async function viewOrders(row: any) {
    let orders: any[] = [];
    try {
      orders = (await localCaApi.ListAcmeOrders(caIdRef.value, row.id)) || [];
    } catch (e: any) {
      notification.error({ message: String(e?.message || e) });
      return;
    }
    model.success({
      title: `${t("certd.localCa.acmeOrdersTitle")} - ${row.id}`,
      maskClosable: true,
      okText: t("certd.common.close"),
      width: 1000,
      zIndex: 1300,
      content: () => (
        <a-table dataSource={orders} pagination={{ pageSize: 10 }} size="small" rowKey="id">
          <a-table-column title={t("certd.localCa.acmeOrderStatus")} width={110}>
            {{ default: ({ record: order }: any) => <a-tag color={orderColor(order.status)}>{orderStatus(order.status)}</a-tag> }}
          </a-table-column>
          <a-table-column title={t("certd.localCa.acmeOrderCertStatus")} width={100}>
            {{
              default: ({ record: order }: any) =>
                order.serialNumber ? <a-tag color={order.certRevoked ? "red" : "green"}>{order.certRevoked ? t("certd.localCa.certStatusRevoked") : t("certd.localCa.certStatusActive")}</a-tag> : <span>-</span>,
            }}
          </a-table-column>
          <a-table-column title={t("certd.localCa.certDomain")} width={220}>
            {{ default: ({ record: order }: any) => (order.identifiers || []).map((item: any) => item.value).join(", ") }}
          </a-table-column>
          <a-table-column title={t("certd.localCa.certSerial")} dataIndex="serialNumber" width={240} />
          <a-table-column title={t("certd.localCa.eabOrderType")} width={100} align="center">
            {{ default: ({ record: order }: any) => <a-tag color={order.directIssue ? "green" : "default"}>{order.directIssue ? t("certd.localCa.orderDirectIssueYes") : t("certd.localCa.orderDirectIssueNo")}</a-tag> }}
          </a-table-column>
          <a-table-column title={t("certd.common.createTime")} width={180}>
            {{ default: ({ record: order }: any) => <span style={{ whiteSpace: "nowrap" }}>{formatTime(order.createTime)}</span> }}
          </a-table-column>
          <a-table-column title={t("certd.localCa.certActions")} width={120} align="center">
            {{
              default: ({ record: order }: any) =>
                order.certPem ? (
                  <a-button type="link" size="small" onClick={() => viewOrderCert(order)}>
                    {t("certd.localCa.viewCertInfo")}
                  </a-button>
                ) : (
                  <span>-</span>
                ),
            }}
          </a-table-column>
        </a-table>
      ),
    });
  }

  async function viewOrderCert(order: any) {
    if (!order.certPem) {
      return;
    }
    const res = await localCaApi.GetCertDetail(order.certPem);
    model.success({
      title: t("certd.localCa.viewTitle"),
      maskClosable: true,
      okText: t("certd.common.confirm"),
      width: 800,
      zIndex: 1400,
      content: () => <CertView cert={{ crt: order.certPem, key: "", ic: "", detail: res.detail }} />,
    });
  }

  function toggleStatus(row: any) {
    const status = row.status === "valid" ? "deactivated" : "valid";
    const title = status === "valid" ? t("certd.localCa.acmeEnableConfirm") : t("certd.localCa.acmeDisableConfirm");
    Modal.confirm({
      title,
      content: t("certd.localCa.acmeStatusConfirmHint"),
      okText: t("certd.common.confirm"),
      cancelText: t("certd.common.cancel"),
      zIndex: 1400,
      async onOk() {
        const submit = async () => {
          await localCaApi.SetAcmeAccountStatus(caIdRef.value, row.id, status, status === "valid" ? getSecretAccessToken() : undefined);
          notification.success({ message: t("certd.localCa.acmeStatusChanged") });
          await crudExpose.doRefresh();
        };
        if (status === "valid") {
          await openStepUp(t("certd.localCa.acmeStepUpTitle"), t("certd.localCa.acmeStepUpDesc"), submit);
        } else {
          await submit();
        }
      },
    });
  }

  return {
    crudOptions: {
      settings: { plugins: { rowSelection: { enabled: false } } },
      request: { pageRequest },
      toolbar: { show: false },
      search: { show: true },
      pagination: { show: false },
      table: { rowKey: "id" },
      rowHandle: {
        title: t("certd.localCa.accessActions"),
        width: 200,
        fixed: "right",
        buttons: {
          view: { show: false },
          edit: { show: false },
          remove: { show: false },
          copy: { show: false },
          viewEab: {
            type: "link",
            text: t("certd.localCa.acmeViewEab"),
            show: compute(({ row }) => !!row.eabId),
            click: async ({ row }) => {
              await viewEab(row);
            },
          },
          orders: {
            type: "link",
            text: t("certd.localCa.acmeViewOrders"),
            click: async ({ row }) => {
              await viewOrders(row);
            },
          },
          toggle: {
            type: "link",
            text: t("certd.localCa.acmeToggleStatus"),
            show: compute(({ row }) => row.status === "valid" || !row.eabRevoked),
            click: async ({ row }) => {
              toggleStatus(row);
            },
          },
        },
      },
      columns: {
        keyword: {
          title: t("certd.localCa.acmeAccountKeyword"),
          type: "text",
          form: { show: false },
          search: { show: true, col: { span: 8 }, component: { placeholder: t("certd.localCa.acmeAccountKeywordPlaceholder") } },
          column: { show: false },
        },
        statusKey: {
          title: t("certd.localCa.acmeStatus"),
          type: "dict-select",
          dict: dict({
            data: [
              { label: t("certd.localCa.acmeAccountValid"), value: "valid", color: "green" },
              { label: t("certd.localCa.acmeAccountDisabled"), value: "deactivated", color: "orange" },
              { label: t("certd.localCa.acmeAccountRisk"), value: "risk", color: "red" },
            ],
          }),
          form: { show: false },
          search: { show: true, col: { span: 6 } },
          column: { show: false },
        },
        status: {
          title: t("certd.localCa.acmeStatus"),
          type: "text",
          column: {
            width: 90,
            cellRender({ row }) {
              if (row.status === "valid") {
                return <a-tag color="green">{t("certd.localCa.acmeAccountValid")}</a-tag>;
              }
              if (row.eabRevoked) {
                return <a-tag color="red">{t("certd.localCa.acmeAccountRisk")}</a-tag>;
              }
              return <a-tag color="orange">{t("certd.localCa.acmeAccountDisabled")}</a-tag>;
            },
          },
        },
        id: { title: t("certd.localCa.acmeAccountId"), type: "text", column: { width: 190, ellipsis: true } },
        eab: {
          title: t("certd.localCa.acmeAccountEab"),
          type: "text",
          column: {
            width: 170,
            ellipsis: true,
            cellRender({ row }) {
              if (!row.eabId) {
                return <a-tag color="red">{t("certd.localCa.acmeAccountNoEab")}</a-tag>;
              }
              return (
                <>
                  <span style={{ textDecoration: row.eabDisabled || row.eabRevoked ? "line-through" : "none", color: row.eabDisabled || row.eabRevoked ? "#999" : undefined }}>{row.eabName || row.eabKid}</span>
                  {row.eabPrivileged ? (
                    <a-tag color="orange" class="ml-1">
                      {t("certd.localCa.eabTypePrivileged")}
                    </a-tag>
                  ) : null}
                </>
              );
            },
          },
        },
        owner: {
          title: t("certd.localCa.acmeOwner"),
          type: "text",
          column: { width: 150, ellipsis: true, cellRender: ({ row }) => ownerLabel(row) },
        },
        contact: {
          title: t("certd.localCa.acmeContact"),
          type: "text",
          column: { width: 170, ellipsis: true, cellRender: ({ row }) => (row.contact || []).join(", ") || "-" },
        },
        orderCount: { title: t("certd.localCa.acmeOrders"), type: "number", column: { width: 80, align: "center" } },
        issuedCount: { title: t("certd.localCa.acmeIssued"), type: "number", column: { width: 80, align: "center" } },
        createTime: {
          title: t("certd.localCa.certApplyTime"),
          type: "datetime",
          column: { width: 165, cellRender: ({ value }) => formatTime(value) },
        },
        caName: {
          title: t("certd.localCa.eabCa"),
          type: "text",
          column: { width: 150, ellipsis: true, cellRender: ({ row }) => row.caName || `#${row.caId}` },
        },
      },
    },
  };
}
