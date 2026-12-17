<template>
  <div class="local-ca-tab-crud">
    <fs-crud v-bind="crudBinding" />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted } from "vue";
import { useFs } from "@fast-crud/fast-crud";
import createAccountsCrudOptions from "../crud-accounts";

defineOptions({ name: "LocalCaAcmeAccounts" });

const props = defineProps<{ caId: number }>();
const caIdRef = computed(() => props.caId);
const { crudBinding, crudExpose } = useFs({ createCrudOptions: createAccountsCrudOptions, context: { caIdRef } });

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
