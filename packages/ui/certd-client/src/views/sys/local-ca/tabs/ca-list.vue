<template>
  <div class="local-ca-tab-ca-list">
    <fs-crud ref="crudRef" class="local-ca-crud" v-bind="crudBinding"></fs-crud>
    <LocalCaView ref="caViewRef" :on-export="row => caExportHandler?.(row)" :on-acme-enable="row => caAcmeEnableHandler?.(row)" :on-changed="() => crudExpose.doRefresh()" />
    <LocalCaManageDialog v-model:open="manageOpen" :ca-id="manageCaId" :ca="manageCa" :tab="manageTab" @loaded="onManageLoaded" @action="onManageAction" />
  </div>
</template>

<script lang="ts" setup>
import { onMounted, ref } from "vue";
import { useRoute } from "vue-router";
import { useFs } from "@fast-crud/fast-crud";
import { notification } from "ant-design-vue";
import createCrudOptions from "../crud";
import LocalCaView from "../ca-view.vue";
import LocalCaManageDialog from "../ca-manage-dialog.vue";
import { useMounted } from "/@/use/use-mounted";
import { useI18n } from "/src/locales";

defineOptions({
  name: "LocalCaTabCaList",
});

const route = useRoute();
const { t } = useI18n();
const caViewRef = ref<any>();
const caExportHandler = ref<any>();
const caAcmeEnableHandler = ref<any>();
const manageOpen = ref(false);
const manageCaId = ref<number | undefined>();
const manageCa = ref<any>();
const manageTab = ref<string | undefined>("permissions");
const manageActions = ref<any>({});

function openManageDialog(row: any) {
  manageCaId.value = Number(row.id);
  manageCa.value = row;
  manageTab.value = "permissions";
  manageOpen.value = true;
}

function onManageLoaded(ca: any) {
  manageCa.value = ca;
}

async function onManageAction(action: "view" | "rotate" | "revoke" | "archive") {
  const handler = manageActions.value?.[action];
  if (!handler) {
    notification.warning({ message: t("certd.localCa.manageActionNotReady") });
    return;
  }
  // 先关闭管理弹窗，避免确认弹窗叠加在管理弹窗上造成上下误点
  manageOpen.value = false;
  await handler(manageCa.value);
}

const context: any = {
  caViewRef,
  caExportHandler,
  caAcmeEnableHandler,
  openManageDialog,
  manageActions,
};
const { crudBinding, crudRef, crudExpose } = useFs({ createCrudOptions, context });

useMounted(async () => {
  await crudExpose.doRefresh();
});

onMounted(() => {
  const caId = Number(route.query.caId);
  const tab = route.query.tab as string;
  if (caId && tab) {
    manageCaId.value = caId;
    manageCa.value = undefined;
    manageTab.value = tab;
    manageOpen.value = true;
  }
});
</script>

<style lang="less">
.local-ca-tab-ca-list {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;

  .local-ca-crud {
    flex: 1;
    min-height: 0;
  }
}
</style>
