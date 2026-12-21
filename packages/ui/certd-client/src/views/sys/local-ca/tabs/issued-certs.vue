<template>
  <div class="local-ca-tab-issued-certs">
    <a-alert type="info" show-icon class="mb-3" :message="t('certd.localCa.issuedCertsHint')" />
    <fs-crud v-bind="crudBinding" />
  </div>
</template>

<script setup lang="tsx">
import { computed } from "vue";
import { Modal, notification } from "ant-design-vue";
import { useFs } from "@fast-crud/fast-crud";
import { useI18n } from "/src/locales";
import { useMounted } from "/@/use/use-mounted";
import { useModal } from "/@/use/use-modal";
import CertView from "/@/views/certd/pipeline/cert-view.vue";
import { useStepUp } from "/@/use/use-step-up";
import { localCaApi } from "../api";
import createIssuedCertsCrudOptions from "../crud-issued-certs";

defineOptions({ name: "LocalCaTabIssuedCerts" });

const props = defineProps<{ caId: number }>();
const { t } = useI18n();
const model = useModal();
const { openStepUp } = useStepUp();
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
