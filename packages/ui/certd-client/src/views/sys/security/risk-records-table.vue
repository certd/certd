<template>
  <div class="security-risk-table">
    <FnCrud ref="tableRef" v-bind="tableOptions">
      <template #header>
        <div class="risk-table-header">
          <p>扫描拦截、注入特征与可疑流水线统一审计</p>
        </div>
      </template>
    </FnCrud>
  </div>
</template>

<script lang="tsx" setup>
import { reactive, ref } from "vue";
import { RouterLink } from "vue-router";
import { notification } from "ant-design-vue";
import { model, compute, DictStore, FnButton, FnCrud, type FnButtonItem, type FnCrudOptions, type FnCrudState, type FnFormProps, type FnTablePageQuery, type FnTablePageResult, useFnCrud } from "/@/components/table";
import permissionUtil from "/@/plugin/permission/util.permission";
import { useI18n } from "/src/locales";
import { RiskRecord, RiskReviewStatus, securityMonitorApi } from "./api";

const emit = defineEmits<{ changed: [] }>();
const { t } = useI18n();
const tableRef = ref<{
  search: { getSearchForm: () => Record<string, any> };
  form: { openFormDialog: (options: FnFormProps) => Promise<Record<string, any> | undefined> };
  table: {
    refresh: () => Promise<void>;
    getSelectedRowKeys: () => Array<string | number>;
    clearSelection: () => void;
  };
}>();
const batchLoading = ref(false);
const reviewStatusOptions: { value: RiskReviewStatus; key: string }[] = [
  { value: "pending", key: "reviewPending" },
  { value: "processed", key: "reviewProcessed" },
  { value: "notRequired", key: "reviewNotRequired" },
];
const riskTypeDict = new DictStore({
  data: [
    { label: "全部记录", value: "" },
    { label: "扫描拦截", value: "scan" },
    { label: "注入特征", value: "injection" },
    { label: "可疑流水线", value: "suspicious-pipeline" },
    { label: "密码爆破", value: "password-brute-force" },
    { label: "可疑注册", value: "suspicious-register" },
    { label: "可疑登录", value: "suspicious-login" },
    { label: "已封禁", value: "scan-ban" },
  ],
});
const riskLevelDict = new DictStore({
  data: [
    { label: "低风险", value: "low" },
    { label: "中风险", value: "medium" },
    { label: "高风险", value: "high" },
  ],
});
const reviewStatusDict = new DictStore({
  data: [
    { label: "待处理", value: "pending" },
    { label: "已处理", value: "processed" },
    { label: "无需处理", value: "notRequired" },
  ],
});
const tableOptions = reactive<FnCrudState<RiskRecord>>({
  rowSelect: permissionUtil.hasPermissions("sys:settings:edit") ? { title: "选择风险记录", crossPage: true } : undefined,
  actionbar: {
    buttons: {
      add: { show: false },
      batchReview: {
        text: t("certd.sys.securityMonitor.batchSetReviewStatus"),
        type: "primary",
        show: permissionUtil.hasPermissions("sys:settings:edit"),
        click: openBatchReviewDialog,
      },
      resolveAll: {
        text: "全部标为已处理",
        type: "primary",
        show: permissionUtil.hasPermissions("sys:settings:edit"),
        click: confirmResolveAll,
      },
    },
  },
  search: {
    columns: {
      level: { order: 1, component: { name: "a-select", vModel: "value", placeholder: "风险等级", allowClear: true, options: riskLevelDict.getOptions() }, width: 125 },
      reviewStatus: { order: 2, component: { name: "a-select", vModel: "value", placeholder: "处置状态", allowClear: true, options: reviewStatusDict.getOptions() }, width: 125 },
      keyword: { order: 3, component: { name: "a-input", vModel: "value", placeholder: "搜索 IP、路径或流水线", allowClear: true }, width: 220 },
    },
  },
  columns: {
    createTime: { key: "createTime", title: "时间", cell: { order: 1, width: 190, render: ({ row }) => <span class="time">{formatDate(row.createTime)}</span> } },
    type: {
      key: "type",
      title: "风险类型",
      cell: {
        order: 2,
        width: 150,
        dict: riskTypeDict,
        render: ({ row }) => (
          <span class="type">
            <i class={`dot ${dotClass(row.type)}`}></i>
            {typeLabel(row.type)}
          </span>
        ),
      },
    },
    level: { key: "level", title: "风险等级", cell: { order: 3, width: 110, render: ({ row }) => <span class={`pill ${row.level}`}>{levelLabel(row.level)}</span> } },
    userId: { key: "userId", title: "用户 ID", cell: { order: 4, width: 100 } },
    ip: { key: "ip", title: "来源 IP", cell: { order: 5, width: 150 } },
    path: { key: "path", title: "请求路径", cell: { order: 6, width: 260, ellipsis: true } },
    pipelineName: {
      key: "pipelineName",
      title: "关联流水线",
      cell: {
        order: 7,
        width: 190,
        render: ({ row }) => {
          let pipelineName = row.pipelineName;
          if (!pipelineName && row.pipelineId) {
            pipelineName = `#${row.pipelineId}`;
          }
          if (row.pipelineId) {
            return (
              <RouterLink class="pipeline" to={{ path: "/cert/pipeline/detail", query: { id: row.pipelineId, editMode: "false" } }}>
                {pipelineName}
              </RouterLink>
            );
          }
          return <span class="pipeline">{pipelineName || "—"}</span>;
        },
      },
    },
    status: {
      key: "status",
      title: t("certd.sys.securityMonitor.recordStatus"),
      cell: {
        order: 8,
        width: 120,
        render: ({ row }) => {
          let statusClass = "done";
          let statusText = t("certd.sys.securityMonitor.recordStatusDetected");
          if (row.status === "banned") {
            statusClass = "high";
            statusText = t("certd.sys.securityMonitor.recordStatusBanned");
          } else if (row.status === "alerted") {
            statusText = t("certd.sys.securityMonitor.recordStatusAlerted");
          }
          return <span class={`pill ${statusClass}`}>{statusText}</span>;
        },
      },
    },
    reviewStatus: {
      key: "reviewStatus",
      title: t("certd.sys.securityMonitor.reviewStatus"),
      cell: {
        order: 9,
        width: 120,
        render: ({ row }) => {
          const status = row.reviewStatus || "pending";
          return <span class={`pill review-${status}`}>{reviewStatusLabel(status)}</span>;
        },
      },
    },
    detail: { key: "detail", title: "风险详情", cell: { order: 10, width: 280, ellipsis: true } },
    actions: {
      key: "actions",
      title: "操作",
      cell: {
        width: 130,
        fixed: "right",
        render: ({ row }) => {
          const record = row as RiskRecord;
          if (!permissionUtil.hasPermissions("sys:settings:edit")) {
            return null;
          }
          const items: FnButtonItem[] = reviewStatusOptions
            .filter(option => record.reviewStatus !== option.value)
            .map(option => ({
              key: `review-${option.value}`,
              label: `标记为${t(`certd.sys.securityMonitor.${option.key}`)}`,
              onClick: () => updateRiskReviewStatus(record, option.value),
            }));
          if (record.ip && record.ip !== "unknown" && !(record.type === "scan-ban" && record.status === "banned")) {
            items.push({ key: "banIp", label: "封禁 IP", danger: true, onClick: () => confirmBan("ip", record.ip) });
          }
          if (record.ip && record.ip !== "unknown" && record.type === "scan-ban" && record.status === "banned") {
            items.push({ key: "unblockIp", label: "解除 IP 封禁", onClick: () => confirmUnblock(record.ip, record.id) });
          }
          if (record.ip && record.ip !== "unknown") {
            items.push({ key: "allowIp", label: "IP 加白名单", onClick: () => confirmAllow("ip", record.ip) });
          }
          if (Number.isSafeInteger(record.userId) && record.userId > 0) {
            items.push({ key: "banUser", label: "封禁用户", danger: true, onClick: () => confirmBan("user", String(record.userId)) });
            items.push({ key: "allowUser", label: "用户加白名单", onClick: () => confirmAllow("user", String(record.userId)) });
          }
          return <FnButton text="更多操作" type="link" buttonType="dropdown" items={items} />;
        },
      },
    },
  },
  request: { pageRequest },
  tabs: { refCol: "type" },
  id: "security-monitor-table",
  table: {
    minWidth: 1650,
    rowKey: "id",
    emptyText: "暂无风险记录",
  },
  pagination: { current: 1, pageSize: 20, pageSizeOptions: ["10", "20", "30", "40", "50", "100"], showTotal: total => `共 ${total} 条` },
});
useFnCrud(tableOptions);

async function pageRequest(query: FnTablePageQuery): Promise<FnTablePageResult<RiskRecord>> {
  return await securityMonitorApi.riskRecordsPage({
    page: { offset: query.page.offset, limit: query.page.limit },
    query: query.query,
    sort: query.sort || { prop: "id", asc: false },
    tabsName: "type",
  });
}
function typeLabel(type: string) {
  return (
    { scan: "URL 扫描", injection: "注入特征", "suspicious-pipeline": "可疑流水线", "password-brute-force": "密码爆破", "suspicious-register": "可疑注册", "suspicious-login": "可疑登录", "scan-ban": "IP 封禁" }[type] ||
    type
  );
}
function dotClass(type: string) {
  if (type === "scan") return "green";
  if (type === "injection") return "orange";
  return "";
}
function levelLabel(level: string) {
  return { low: "低风险", medium: "中风险", high: "高风险" }[level] || level;
}
function reviewStatusLabel(status: RiskReviewStatus) {
  const option = reviewStatusOptions.find(item => item.value === status);
  return option ? t(`certd.sys.securityMonitor.${option.key}`) : status;
}
function formatDate(value: string | number) {
  return new Date(value).toLocaleString("zh-CN", { hour12: false });
}
async function openBatchReviewDialog() {
  const ids = (tableRef.value?.table.getSelectedRowKeys() || []).map(String);
  if (ids.length === 0 || batchLoading.value) {
    notification.info({ message: t("certd.sys.securityMonitor.batchReviewStatusPlaceholder") });
    return;
  }
  await tableRef.value?.form.openFormDialog({
    title: t("certd.sys.securityMonitor.batchSetReviewStatus"),
    width: 480,
    initialForm: { reviewStatus: undefined },
    columns: {
      reviewStatus: {
        title: t("certd.sys.securityMonitor.reviewStatus"),
        span: 24,
        rules: [{ required: true, message: t("certd.sys.securityMonitor.batchReviewStatusPlaceholder") }],
        component: {
          name: "a-select",
          vModel: "value",
          placeholder: t("certd.sys.securityMonitor.batchReviewStatusPlaceholder"),
          options: reviewStatusOptions.map(option => ({ value: option.value, label: t(`certd.sys.securityMonitor.${option.key}`) })),
        },
      },
    },
    onSubmit: async ({ form }) => {
      await batchUpdateRiskReviewStatus(ids, form?.reviewStatus);
    },
  });
}
async function batchUpdateRiskReviewStatus(ids: string[], reviewStatus?: RiskReviewStatus) {
  if (!reviewStatus || ids.length === 0 || batchLoading.value) {
    return;
  }
  batchLoading.value = true;
  try {
    await securityMonitorApi.updateRiskReviewStatuses(ids, reviewStatus);
    notification.success({ message: t("certd.sys.securityMonitor.batchUpdateReviewStatusSuccess", { count: ids.length }) });
    clearRiskSelection();
    emit("changed");
  } catch (error: any) {
    notification.error({ message: t("certd.sys.securityMonitor.batchUpdateReviewStatusError"), description: error.message });
  } finally {
    batchLoading.value = false;
  }
}
function confirmResolveAll() {
  const type = String(tableRef.value?.search.getSearchForm().type || "");
  let scopeLabel = "全部风险记录（不限当前页，忽略其他筛选条件）";
  if (type) {
    scopeLabel = `当前“${typeLabel(type)}”类型下的全部风险记录（不限当前页，忽略其他筛选条件）`;
  }
  return model.confirm({
    title: "全部标记为已处理",
    body: () => `将${scopeLabel}的处置状态更新为“已处理”，是否继续？`,
    buttons: {
      confirm: {
        text: "确认处理",
        onClick: resolveAllRiskRecords,
      },
    },
  });
}
async function resolveAllRiskRecords() {
  if (batchLoading.value) {
    return;
  }
  batchLoading.value = true;
  try {
    const type = String(tableRef.value?.search.getSearchForm().type || "");
    const result = await securityMonitorApi.markAllRiskRecordsProcessed(type || undefined);
    notification.success({ message: `已将 ${result.updated} 条风险记录标记为已处理` });
    clearRiskSelection();
    emit("changed");
  } catch (error: any) {
    notification.error({ message: "批量标记失败", description: error.message });
  } finally {
    batchLoading.value = false;
  }
}
function clearRiskSelection() {
  tableRef.value?.table.clearSelection();
}
async function updateRiskReviewStatus(row: RiskRecord, reviewStatus: RiskReviewStatus) {
  try {
    await securityMonitorApi.updateRiskReviewStatus(row.id, reviewStatus);
    notification.success({ message: t("certd.sys.securityMonitor.updateReviewStatusSuccess") });
    emit("changed");
  } catch (error: any) {
    notification.error({ message: t("certd.sys.securityMonitor.updateReviewStatusError"), description: error.message });
  }
}
function confirmBan(targetType: "ip" | "user", targetValue: string) {
  let targetLabel = `IP ${targetValue}`;
  let description = "封禁后将禁止该 IP 访问本站。";
  if (targetType === "user") {
    targetLabel = `用户 ID ${targetValue}`;
    description = "封禁后将禁止该用户访问本站及运行流水线。";
  }
  return model.confirm({
    title: "确认封禁",
    body: () => `确定封禁 ${targetLabel} 吗？${description}本次为永久封禁，可在封禁管理中解除。`,
    buttons: {
      confirm: {
        text: "确认封禁",
        danger: true,
        onClick: async () => {
          await securityMonitorApi.addBan({ targetType, targetValue, action: "ban", scope: "access", reason: "从风险记录手动封禁" });
          notification.success({ message: `${targetLabel} 已封禁` });
          emit("changed");
        },
      },
    },
  });
}
function confirmAllow(targetType: "ip" | "user", targetValue: string) {
  let targetLabel = `IP ${targetValue}`;
  let successMessage = "IP 已加入白名单";
  if (targetType === "user") {
    targetLabel = `用户 ID ${targetValue}`;
    successMessage = "用户已加入白名单";
  }
  return model.confirm({
    title: "加入白名单",
    body: () => `确定将 ${targetLabel} 加入白名单吗？`,
    buttons: {
      confirm: {
        text: "加入白名单",
        onClick: async () => {
          await securityMonitorApi.addBan({ targetType, targetValue, action: "allow", scope: "access", reason: "从风险记录加入白名单" });
          notification.success({ message: successMessage });
          emit("changed");
        },
      },
    },
  });
}
function confirmUnblock(ip: string, riskRecordId: string) {
  return model.confirm({
    title: "解除 IP 封禁",
    body: () => `确定解除 ${ip} 的封禁吗？`,
    buttons: {
      confirm: {
        text: "解除封禁",
        onClick: async () => {
          await securityMonitorApi.unblock(ip, riskRecordId);
          notification.success({ message: "IP 已解除封禁" });
          emit("changed");
          await refresh();
        },
      },
    },
  });
}
async function refresh() {
  await tableRef.value?.table.refresh();
}

defineExpose({ refresh });
</script>

<style lang="less">
.security-risk-table {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;

  > .fn-crud {
    min-height: 0;
    flex: 1;
  }

  .time,
  .ip {
    color: #46546b;
    // font-family: ui-monospace, Consolas, monospace;
  }

  .type {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    // font-weight: 600;
  }

  .risk-table-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 12px;

    > p {
      margin: 0;
      color: #8490a3;
      font-size: 13px;
    }
  }

  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #e54b4b;

    &.orange {
      background: #ec9a3d;
    }

    &.green {
      background: #16a36b;
    }
  }

  .pill {
    display: inline-block;
    padding: 3px 6px;
    border-radius: 6px;
    font-size: 12px;
    // font-weight: 600;

    &.low,
    &.done {
      color: #16885d;
      background: #eaf8f1;
    }

    &.medium {
      color: #a56718;
      background: #fff7e8;
    }

    &.high {
      color: #c83737;
      background: #fff0f0;
    }

    &.review-pending {
      color: #a56718;
      background: #fff7e8;
    }

    &.review-processed,
    &.review-notRequired {
      color: #16885d;
      background: #eaf8f1;
    }
  }

  .pipeline {
    color: #375fc4;
    font-weight: 600;
  }

  .dark & {
    .time,
    .ip {
      color: rgba(255, 255, 255, 0.75);
    }

    .pill {
      &.low,
      &.done {
        color: #73d13d;
        background: #162312;
      }

      &.medium {
        color: #ffc53d;
        background: #2b2111;
      }

      &.high {
        color: #ff7875;
        background: #2a1215;
      }

      &.review-pending {
        color: #ffc53d;
        background: #2b2111;
      }

      &.review-processed,
      &.review-notRequired {
        color: #73d13d;
        background: #162312;
      }
    }
  }
}
</style>
