<template>
  <div class="access-selector">
    <span v-if="multiple && selectedIds.length" class="mr-5 cd-flex-inline">
      <a-tag v-for="id in selectedIds" :key="id" class="mr-5" color="green">{{ targetNames.get(id) || id }}</a-tag>
      <fs-icon class="cd-icon-button" icon="ion:close-circle-outline" @click="clear"></fs-icon>
    </span>
    <span v-else-if="!multiple && modelValue" class="mr-5 cd-flex-inline">
      <a-tag class="mr-5" color="green">{{ target?.name || modelValue }}</a-tag>
      <fs-icon class="cd-icon-button" icon="ion:close-circle-outline" @click="clear"></fs-icon>
    </span>
    <span v-else class="mlr-5 text-gray">{{ placeholder }}</span>
    <a-button class="ml-5" :disabled="disabled" :size="size" @click="chooseForm.open">{{ t("certd.access.select") }}</a-button>
    <a-form-item-rest v-if="chooseForm.show">
      <a-modal v-model:open="chooseForm.show" :title="t('certd.access.selectProvider')" width="900px" @ok="chooseForm.ok">
        <div style="height: 400px; position: relative">
          <cert-access-modal v-model="selectedId" :type="type" :multiple="multiple" :subtype="subtype" :from="accessFrom"></cert-access-modal>
        </div>
      </a-modal>
    </a-form-item-rest>
  </div>
</template>

<script lang="ts">
import { computed, defineComponent, reactive, ref, watch, inject, onMounted, type PropType } from "vue";
import CertAccessModal from "./access/index.vue";
import { createAccessApi } from "../api";
import { notification } from "ant-design-vue";
import { useUserStore } from "/@/store/user";
import { useProjectStore } from "/@/store/project";
import { useI18n } from "/@/locales";

type AccessId = number | string;
type AccessValue = AccessId | AccessId[] | null;
type AccessInfo = { name: string };

export default defineComponent({
  name: "AccessSelector",
  components: { CertAccessModal },
  props: {
    modelValue: {
      type: [Number, String, Array] as PropType<AccessValue>,
      default: null,
    },
    multiple: {
      type: Boolean,
      default: false,
    },
    type: {
      type: String,
      default: "aliyun",
    },
    subtype: {
      type: String,
      default: "",
    },
    placeholder: {
      type: String,
      default: "请选择",
    },
    size: {
      type: String,
      default: "middle",
    },
    from: {
      type: String, //user | sys
    },
    disabled: {
      type: Boolean,
      default: false,
    },
    defaultSelect: {
      type: Boolean,
      default: false,
    },
  },
  emits: ["update:modelValue", "change", "selectedChange"],
  setup(props, ctx) {
    const { t } = useI18n();
    const inheritedFrom = inject<string>("getFromType", "user");
    const accessFrom = props.from ?? inheritedFrom;
    const api = createAccessApi(accessFrom);

    const target = ref<AccessInfo | null>(null);
    const selectedId = ref<AccessValue>(null);
    const selectedIds = computed<AccessId[]>(() => {
      if (Array.isArray(props.modelValue)) {
        return props.modelValue;
      }
      if (props.modelValue) {
        return [props.modelValue];
      }
      return [];
    });
    const targetNames = ref(new Map<AccessId, string>());

    async function loadTargets(ids: AccessId[]): Promise<AccessInfo[]> {
      return Promise.all(ids.map(id => api.GetSimpleInfo(Number(id))));
    }

    function clear() {
      if (props.disabled) {
        return;
      }
      emitValue(null);
    }

    const userStore = useUserStore();
    const projectStore = useProjectStore();

    async function emitValue(value: AccessValue) {
      const userId = userStore.userInfo.id;
      const isEnterprice = projectStore.isEnterprise;
      if (pipeline?.value) {
        if (isEnterprice) {
          const projectId = projectStore.currentProjectId;
          if (pipeline?.value?.projectId !== projectId) {
            notification.error({ message: `对不起，您不能修改其他项目流水线的授权` });
            return;
          }
        } else {
          if (pipeline?.value && pipeline.value.userId !== userId) {
            notification.error({ message: `对不起，您不能修改他人流水线的授权` });
            return;
          }
        }
      }

      if (props.multiple) {
        const ids = Array.isArray(value) ? value : [];
        const targets = await loadTargets(ids);
        ctx.emit("change", ids);
        ctx.emit("update:modelValue", ids);
        ctx.emit("selectedChange", targets);
        return;
      }
      const id = Array.isArray(value) ? value[0] : value;
      const info = Number(id) > 0 ? await api.GetSimpleInfo(Number(id)) : null;
      ctx.emit("change", id ?? "");
      ctx.emit("update:modelValue", id ?? "");
      ctx.emit("selectedChange", info);
    }

    watch(
      [selectedIds, () => props.multiple],
      async ([ids, multiple], _, onCleanup) => {
        let current = true;
        onCleanup(() => {
          current = false;
        });
        target.value = null;
        targetNames.value = new Map();
        if (multiple) {
          const targets = await loadTargets(ids);
          if (current) {
            targetNames.value = new Map(ids.map((id, index) => [id, targets[index]?.name]));
          }
        } else if (Number(ids[0]) > 0) {
          const info = await api.GetSimpleInfo(Number(ids[0]));
          if (current) {
            target.value = info;
          }
        }
      },
      {
        immediate: true,
      }
    );

    const providerDefine = ref({});

    async function refreshProviderDefine(type: any) {
      providerDefine.value = await api.GetProviderDefine(type);
    }
    watch(
      () => {
        return props.type;
      },
      async value => {
        await refreshProviderDefine(value);
      },
      {
        immediate: true,
      }
    );

    //当不在pipeline中编辑时，可能为空
    const pipeline = inject("pipeline", null);

    const chooseForm = reactive({
      show: false,
      open() {
        if (props.multiple) {
          selectedId.value = [...selectedIds.value];
        } else {
          selectedId.value = selectedIds.value[0] ?? null;
        }
        chooseForm.show = true;
      },
      ok: () => {
        emitValue(selectedId.value);
        chooseForm.show = false;
      },
    });

    // async function selectFirst(clearCurrent = false) {
    //   if (!clearCurrent && props.modelValue) {
    //     return;
    //   }
    //   const searchForm = projectStore.getSearchForm();
    //   const query: any = {
    //     query: {
    //       type: props.type,
    //       ...searchForm,
    //     },
    //     page: { page: 1, pageSize: 1 },
    //     sort: { prop: "id", order: "ascending" },
    //   };
    //   if (props.subtype) {
    //     query.query.subtype = props.subtype;
    //   }
    //   const res = await api.GetList(query);
    //   const records = res?.records || [];
    //   if (records.length > 0) {
    //     await emitValue(records[0].id);
    //   }
    // }

    onMounted(async () => {
      // if (!props.defaultSelect) {
      //   return;
      // }
      // await selectFirst();
    });

    return {
      t,
      accessFrom,
      clear,
      target,
      targetNames,
      selectedId,
      selectedIds,
      providerDefine,
      chooseForm,
      // selectFirst,
    };
  },
});
</script>
<style lang="less">
.access-selector {
}
</style>
