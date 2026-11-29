<template>
  <div class="local-ca-acme-service-inner">
    <div class="acme-service-section">
      <div class="acme-service-section__title">{{ t("certd.localCa.acmeAccessTitle") }}</div>
      <LocalCaAcmeAccess :key="'access-' + caId" :ca-id="caId" :run-step-up="action => openStepUp(t('certd.localCa.acmeAccessStepUpTitle'), t('certd.localCa.acmeAccessStepUpDesc'), action)" />
    </div>
    <div class="acme-service-section">
      <div class="acme-service-section__title">{{ t("certd.localCa.eabManagerTitle") }}</div>
      <div class="acme-service-crud">
        <fs-crud v-bind="eabCrudBinding" />
      </div>
    </div>
    <div class="acme-service-section">
      <div class="acme-service-section__title">{{ t("certd.localCa.acmeAccounts") }}</div>
      <div class="acme-service-crud">
        <fs-crud v-bind="accountsCrudBinding" />
      </div>
    </div>
  </div>
</template>

<script lang="tsx" setup>
import { computed, nextTick, onMounted, watch } from "vue";
import { useFs } from "@fast-crud/fast-crud";
import { useI18n } from "/src/locales";
import LocalCaAcmeAccess from "../acme-access.vue";
import createEabCrudOptions from "../crud-eab";
import createAccountsCrudOptions from "../crud-accounts";
import { useLocalCaDialogs } from "../use";
import { useStepUp } from "../use-step-up";

defineOptions({
  name: "LocalCaAcmeServiceInner",
});

const props = defineProps<{ caId: number }>();

const { t } = useI18n();
const { openStepUp } = useStepUp();
const caIdRef = computed(() => props.caId);

const { openCreateEab, openEditEab, openLeakRevoke, openAssignAccount } = useLocalCaDialogs({});
const eabContext: any = {
  caIdRef,
  openCreateEab,
  openEditEab,
  openLeakRevoke,
  openAssignAccount,
  runStepUp: (action: () => Promise<void>) => openStepUp(t("certd.localCa.eabStepUpTitle"), t("certd.localCa.eabStepUpDesc"), action),
};
const { crudBinding: eabCrudBinding, crudExpose: eabCrudExpose } = useFs({ createCrudOptions: createEabCrudOptions, context: eabContext });

const accountsContext: any = { caIdRef };
const { crudBinding: accountsCrudBinding, crudExpose: accountsCrudExpose } = useFs({ createCrudOptions: createAccountsCrudOptions, context: accountsContext });

async function refreshAll() {
  if (!props.caId) {
    return;
  }
  await nextTick();
  await Promise.all([eabCrudExpose.doRefresh({ scrollTop: false }), accountsCrudExpose.doRefresh({ scrollTop: false })]);
}

watch(() => props.caId, refreshAll);
onMounted(refreshAll);
</script>

<style lang="less">
.local-ca-acme-service-inner {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;

  .acme-service-section {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-bottom: 16px;

    & + .acme-service-section {
      border-top: 1px solid var(--border-color-split, #f0f0f0);
      padding-top: 16px;
    }
  }

  .acme-service-section__title {
    font-size: 14px;
    font-weight: 600;
  }

  .acme-service-crud {
    display: flex;
    flex-direction: column;
    height: 320px;
    min-height: 260px;
    overflow: hidden;

    // fs-crud 的外层容器撑满固定高度，搜索区和表头留在内部，表格自身滚动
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
}
</style>
