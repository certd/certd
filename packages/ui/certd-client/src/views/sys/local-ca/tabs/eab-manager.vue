<template>
  <div class="local-ca-tab-crud">
    <fs-crud v-bind="crudBinding" />
  </div>
</template>

<script lang="tsx" setup>
import { computed, onMounted } from "vue";
import { useFs } from "@fast-crud/fast-crud";
import { useI18n } from "/src/locales";
import createEabCrudOptions from "../crud-eab";
import { useLocalCaDialogs } from "../use";
import { useStepUp } from "/@/use/use-step-up";

defineOptions({ name: "LocalCaEabManager" });

const props = defineProps<{ caId: number }>();
const { t } = useI18n();
const { openStepUp } = useStepUp();
const caIdRef = computed(() => props.caId);
const { openCreateEab, openEditEab, openLeakRevoke, openAssignAccount } = useLocalCaDialogs({});
const context: any = {
  caIdRef,
  openCreateEab,
  openEditEab,
  openLeakRevoke,
  openAssignAccount,
  runStepUp: (action: () => Promise<void>) => openStepUp(t("certd.localCa.eabStepUpTitle"), t("certd.localCa.eabStepUpDesc"), action),
};
const { crudBinding, crudExpose } = useFs({ createCrudOptions: createEabCrudOptions, context });

onMounted(() => crudExpose.doRefresh({ scrollTop: false }));
</script>

<style lang="less">
.local-ca-tab-crud {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;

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
