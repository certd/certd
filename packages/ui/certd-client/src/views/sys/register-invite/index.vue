<template>
  <fs-page class="page-sys-register-invite">
    <template #header>
      <div class="title">{{ t("certd.navigation.sysResources.registerInviteManager") }}</div>
    </template>
    <fs-crud ref="crudRef" v-bind="crudBinding" />
  </fs-page>
</template>

<script lang="ts" setup>
import { useFs } from "@fast-crud/fast-crud";
import { useMounted } from "/@/use/use-mounted";
import { useI18n } from "/src/locales";
import createCrudOptions from "./crud";

defineOptions({
  name: "SysRegisterInviteManager",
});

const { t } = useI18n();
const { crudBinding, crudRef, crudExpose } = useFs({ createCrudOptions });
useMounted(() => crudExpose.doRefresh());
</script>

<style lang="less">
.page-sys-register-invite {
  .title {
    display: flex;
    align-items: center;
  }
}
</style>
