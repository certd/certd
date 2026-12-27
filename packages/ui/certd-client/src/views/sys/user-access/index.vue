<template>
  <fs-page>
    <template #header>
      <div class="title">{{ t("certd.navigation.sysResources.userAccessManager") }}</div>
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
  name: "SysUserAccessManager",
});

const { t } = useI18n();
const { crudBinding, crudRef, crudExpose } = useFs({ createCrudOptions });
useMounted(() => crudExpose.doRefresh());
</script>
