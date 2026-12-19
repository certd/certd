<template>
  <div class="local-ca-tab-issued-certs">
    <div v-if="canIssueDual" class="local-ca-issued-toolbar">
      <a-button type="primary" size="small" @click="openIssueDual">
        <fs-icon icon="ph:shield-check" />
        {{ t("certd.localCa.issueDualTitle") }}
      </a-button>
    </div>
    <a-alert type="info" show-icon class="mb-3" :message="t('certd.localCa.issuedCertsHint')" />
    <fs-crud v-bind="crudBinding" />
  </div>
</template>

<script setup lang="tsx">
import { computed } from "vue";
import { Modal, notification } from "ant-design-vue";
import { useFormDialog } from "/@/use/use-dialog";
import { useFs } from "@fast-crud/fast-crud";
import { useI18n } from "/src/locales";
import { useMounted } from "/@/use/use-mounted";
import { useModal } from "/@/use/use-modal";
import CertView from "/@/views/certd/pipeline/cert-view.vue";
import { useStepUp } from "../use-step-up";
import { localCaApi } from "../api";
import createIssuedCertsCrudOptions from "../crud-issued-certs";

defineOptions({ name: "LocalCaTabIssuedCerts" });

const props = defineProps<{ caId: number; ca?: any }>();
const { openFormDialog } = useFormDialog();
const { t } = useI18n();
const model = useModal();
const { openStepUp } = useStepUp();
const canIssueDual = computed(() => props.ca?.caType === "intermediate" && props.ca?.keyType === "sm2" && props.ca?.allowDirectSign === true && !props.ca?.disabled && !props.ca?.revoked && !props.ca?.rotatedToId);

async function openIssueDual() {
  await openFormDialog({
    title: t("certd.localCa.issueDualTitle"),
    body: () => <a-alert type="info" show-icon class="mb-4" message={t("certd.localCa.issueDualHint")} />,
    initialForm: { domains: "", validityDays: 365 },
    columns: {
      domains: {
        title: t("certd.localCa.fields.domains"),
        type: "textarea",
        form: {
          required: true,
          rules: [{ required: true, message: t("certd.common.required") }],
          helper: t("certd.localCa.fields.domainsHelper"),
          component: { rows: 3 },
        },
      },
      validityDays: {
        title: t("certd.localCa.fields.validityDays"),
        type: "number",
        form: { required: true, component: { min: 1, max: 3650 } },
      },
    },
    onSubmit: async (form: any) => {
      const doIssue = async () => {
        const domains = String(form.domains || "")
          .split(/[,\n]+/)
          .map(item => item.trim())
          .filter(Boolean);
        const res = await localCaApi.IssueDual({ id: props.caId, domains, validityDays: Number(form.validityDays || 365) });
        notification.success({ message: t("certd.localCa.issueDualSuccess", { pairId: res.pairId }) });
        await crudExpose.doRefresh({ scrollTop: false });
      };
      const verified = await openStepUp(t("certd.localCa.issueDualStepUpTitle"), t("certd.localCa.issueDualStepUpDesc"), doIssue);
      if (!verified) {
        return false;
      }
    },
  });
}
const caIdRef = computed(() => props.caId);

async function openDetail(row: any) {
  let cert: any;
  if (row.type === "ca") {
    const ca = await localCaApi.GetObj(row.id);
    const res = await localCaApi.GetCertDetail(ca.certPem);
    cert = { crt: ca.certPem, key: "", ic: "", detail: res.detail };
  } else {
    if (!row.crt) {
      notification.error({ message: t("certd.localCa.certNotFound") });
      return;
    }
    const res = await localCaApi.GetCertDetail(row.crt);
    cert = { crt: row.crt, key: "", ic: "", detail: res.detail };
  }
  model.success({
    title: t("certd.localCa.viewTitle"),
    maskClosable: true,
    okText: t("certd.common.confirm"),
    width: 800,
    zIndex: 1400,
    content: () => <CertView cert={cert} />,
  });
}

function revokeCert(row: any) {
  if (row.type === "ca") {
    return;
  }
  Modal.confirm({
    title: t("certd.localCa.revokeConfirmTitle"),
    content: t("certd.localCa.revokeConfirmContent", { domain: row.domains || row.domain }),
    okText: t("certd.localCa.revoke"),
    cancelText: t("certd.common.cancel"),
    okButtonProps: { danger: true },
    zIndex: 1400,
    async onOk() {
      await openStepUp(t("certd.localCa.revokeCertStepUpTitle"), t("certd.localCa.revokeCertStepUpDesc"), async () => {
        await localCaApi.RevokeCert(props.caId, row.id);
        notification.success({ message: t("certd.localCa.revokeSuccess") });
        await crudExpose.doRefresh({ scrollTop: false });
      });
    },
  });
}

const { crudBinding, crudExpose } = useFs({
  createCrudOptions: createIssuedCertsCrudOptions,
  context: { caIdRef, openDetail, revokeCert },
});

useMounted(() => crudExpose.doRefresh({ scrollTop: false }));
</script>

<style lang="less">
.local-ca-tab-issued-certs {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;

  .ant-alert {
    flex: none;
  }

  .local-ca-issued-toolbar {
    flex: none;
    display: flex;
    justify-content: flex-end;
    margin-bottom: 8px;
  }

  > .fs-container,
  > .fs-crud-container {
    flex: 1;
    height: 100%;
    min-height: 0;
    padding: 0;
  }

  .fs-crud-container {
    min-height: 0;
  }

  .fs-crud-table {
    min-height: 0;
  }
}
</style>
