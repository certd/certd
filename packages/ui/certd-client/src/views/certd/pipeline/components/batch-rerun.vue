<template>
  <fs-button icon="icon-park-outline:replay-music" class="need-plus" type="link" :text="t('certd.pipeline.batchRerun')" @click="openFormDialog"></fs-button>
</template>

<script setup lang="ts">
import { dict, useFormWrapper } from "@fast-crud/fast-crud";
import { notification } from "ant-design-vue";
import * as api from "../api";
import { useSettingStore } from "/@/store/settings";
import { useI18n } from "/src/locales";
const { t } = useI18n();

const props = defineProps<{
  selectedRowKeys: any[];
}>();

const emit = defineEmits<{
  change: any;
}>();

async function batchUpdateRequest(form: any) {
  const failedOnly = form.runMode === "failedOnly";
  const force = form.runMode === "force";
  const res = await api.BatchRerun(props.selectedRowKeys, force, failedOnly);
  if (failedOnly) {
    const count = res?.count ?? 0;
    if (count === 0) {
      notification.info({ message: t("certd.pipeline.batchAllSkipped") });
    } else {
      notification.success({
        message: t("certd.pipeline.batchFailedOnlyStarted", {
          count,
          skipped: props.selectedRowKeys.length - count,
        }),
      });
    }
  }
  emit("change");
}

const { openCrudFormDialog } = useFormWrapper();

const settingStore = useSettingStore();

async function openFormDialog() {
  settingStore.checkPlus();
  const crudOptions: any = {
    columns: {
      runMode: {
        title: t("certd.pipeline.batchRunMode"),
        form: {
          value: "normal",
          required: true,
          helper: t("certd.pipeline.batchRunModeHelp"),
          component: {
            name: "fs-dict-radio",
            vModel: "value",
            style: {
              marginTop: "5px",
            },
            dict: dict({
              data: [
                {
                  label: t("certd.pipeline.batchRunModeNormal"),
                  value: "normal",
                },
                {
                  label: t("certd.pipeline.batchForceRerun"),
                  value: "force",
                },
                {
                  label: t("certd.pipeline.batchFailedOnly"),
                  value: "failedOnly",
                },
              ],
            }),
          },
        },
      },
    },
    form: {
      mode: "edit",
      initialForm: {
        runMode: "normal",
      },
      //@ts-ignore
      async doSubmit({ form }) {
        await batchUpdateRequest(form);
      },
      col: {
        span: 22,
      },
      labelCol: {
        style: {
          width: "100px",
        },
      },
      wrapper: {
        title: t("certd.pipeline.batchRerun"),
        width: 600,
      },
    },
  } as any;
  await openCrudFormDialog({ crudOptions });
}
</script>
