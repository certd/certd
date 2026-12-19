<template>
  <a-modal v-model:open="open" :title="t('certd.localCa.manageDialogTitle')" width="min(1400px, calc(100vw - 48px))" :footer="null" destroy-on-close :z-index="1000" class="ca-manage-dialog">
    <div class="ca-manage-dialog__body">
      <div class="ca-manage-dialog__head">
        <div v-if="currentCa" class="ca-manage-dialog__ca">
          <a-tag :color="currentCa.caType === 'root' ? 'purple' : 'blue'">
            {{ currentCa.caType === "root" ? t("certd.localCa.caTypeRoot") : t("certd.localCa.caTypeIntermediate") }}
          </a-tag>
          <span class="name">{{ currentCa.name }}</span>
          <span v-if="currentCa.subjectCn" class="cn">{{ currentCa.subjectCn }}</span>
          <a-tag v-if="currentCa.deleted" color="default">{{ t("certd.localCa.stateArchived") }}</a-tag>
          <a-tag v-else-if="currentCa.rotatedToId" color="orange">{{ t("certd.localCa.rotatedTag") }}</a-tag>
          <a-tag v-else-if="currentCa.disabled" color="red">{{ t("common.disabled") }}</a-tag>
        </div>
        <a-space v-if="currentCa" class="ca-manage-dialog__actions" :size="8">
          <a-button size="small" type="default" @click="emitAction('view')">
            <fs-icon icon="ph:eye" />
            {{ t("certd.localCa.view") }}
          </a-button>
          <a-button v-if="canRotate" size="small" type="default" @click="emitAction('rotate')">
            <fs-icon icon="ph:arrows-clockwise" />
            {{ t("certd.localCa.rotateIntermediate") }}
          </a-button>
          <a-button v-if="canRevoke" size="small" type="default" danger @click="emitAction('revoke')">
            <fs-icon icon="ph:prohibit" />
            {{ t("certd.localCa.revokeIntermediate") }}
          </a-button>
          <a-button v-if="!currentCa.deleted" size="small" type="default" danger @click="emitAction('archive')">
            <fs-icon icon="ph:archive-box" />
            {{ t("certd.localCa.archiveCaTitle") }}
          </a-button>
        </a-space>
      </div>
      <a-tabs v-model:active-key="activeTab" class="ca-manage-dialog__tabs">
        <a-tab-pane key="acme" :tab="t('certd.localCa.tabAcmeService')">
          <template v-if="caId && currentCa">
            <AcmeServiceInner v-if="currentCa.caType === 'intermediate' && currentCa.acmeEnabled" :key="'acme-' + caId" :ca-id="caId" :ca="currentCa" />
            <a-empty v-else :description="currentCa.caType === 'root' ? t('certd.localCa.acmeRootCaHint') : t('certd.localCa.acmeNotEnabledHint')" />
          </template>
        </a-tab-pane>
        <a-tab-pane key="certs" :tab="t('certd.localCa.tabIssuedCerts')">
          <IssuedCerts v-if="caId" :key="'certs-' + caId" :ca-id="caId" :ca="currentCa" />
        </a-tab-pane>
        <a-tab-pane v-if="currentCa?.caType === 'intermediate'" key="permissions" :tab="t('certd.localCa.permissions')">
          <LocalCaAccess v-if="caId" :key="'perm-' + caId" :ca-id="caId" :ca-type="currentCa?.caType" :run-step-up="openStepUp" />
        </a-tab-pane>
        <a-tab-pane v-if="currentCa?.caType === 'intermediate'" key="eab" :tab="t('certd.localCa.eabManagerTitle')">
          <EabManager v-if="caId" :key="'eab-' + caId" :ca-id="caId" />
        </a-tab-pane>
        <a-tab-pane v-if="currentCa?.caType === 'intermediate'" key="accounts" :tab="t('certd.localCa.acmeAccounts')">
          <AcmeAccounts v-if="caId" :key="'accounts-' + caId" :ca-id="caId" />
        </a-tab-pane>
      </a-tabs>
    </div>
  </a-modal>
</template>

<script lang="ts" setup>
import { computed, onMounted, ref, watch } from "vue";
import { notification } from "ant-design-vue";
import { useI18n } from "/src/locales";
import LocalCaAccess from "./ca-access.vue";
import AcmeServiceInner from "./tabs/acme-service-inner.vue";
import IssuedCerts from "./tabs/issued-certs.vue";
import EabManager from "./tabs/eab-manager.vue";
import AcmeAccounts from "./tabs/acme-accounts.vue";
import { useStepUp } from "./use-step-up";
import { localCaApi } from "./api";

defineOptions({ name: "LocalCaManageDialog" });

const props = defineProps<{
  caId?: number;
  ca?: any;
  tab?: string;
}>();

const emit = defineEmits<{
  loaded: [ca: any];
  action: [action: "view" | "rotate" | "revoke" | "archive"];
}>();

const open = defineModel<boolean>("open", { default: false });
const { t } = useI18n();
const { openStepUp } = useStepUp();
const caId = ref<number | undefined>(props.caId);
const currentCa = ref<any>(props.ca);
const activeTab = ref(props.tab || "acme");

const canRotate = computed(() => currentCa.value?.caType === "intermediate" && !currentCa.value?.disabled && !currentCa.value?.revoked && !currentCa.value?.rotatedToId);
const canRevoke = computed(() => canRotate.value);

async function loadCa() {
  if (!caId.value) {
    currentCa.value = undefined;
    return;
  }
  try {
    const ca = await localCaApi.GetObj(Number(caId.value));
    if (ca?.parentId && !ca.parentName) {
      try {
        const parent = await localCaApi.GetObj(Number(ca.parentId));
        ca.parentName = parent?.name || "";
      } catch {
        // 上级名称仅用于展示，读取失败时保留空值
      }
    }
    currentCa.value = ca;
    emit("loaded", ca);
  } catch (e: any) {
    notification.error({ message: String(e?.message || e) });
  }
}

function emitAction(action: "view" | "rotate" | "revoke" | "archive") {
  emit("action", action);
}

watch(
  () => props.caId,
  v => {
    if (v != null) {
      caId.value = v;
      if (props.ca?.id === v) {
        currentCa.value = props.ca;
      } else {
        currentCa.value = undefined;
        loadCa();
      }
    }
  }
);

watch(
  () => props.ca,
  ca => {
    if (ca && Number(ca.id) === Number(caId.value)) {
      currentCa.value = ca;
    }
  }
);

watch(
  () => props.tab,
  v => {
    if (v) {
      activeTab.value = v;
    }
  }
);

// 根CA没有权限管理页签，深链或切换后回退到ACME提示页
watch(currentCa, ca => {
  if (ca?.caType === "root" && ["permissions", "eab", "accounts"].includes(activeTab.value)) {
    activeTab.value = "acme";
  }
});

onMounted(() => {
  if (!currentCa.value && caId.value) {
    loadCa();
  }
});
</script>

<style lang="less">
.ca-manage-dialog {
  .ant-modal-body {
    padding-top: 12px;
  }

  &__body {
    display: flex;
    flex-direction: column;
    min-height: 0;
    height: min(76vh, 720px);
  }

  &__head {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }

  &__ca {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    color: var(--text-color-2, #666);

    .name {
      font-weight: 600;
      color: var(--text-color, #333);
    }

    .cn {
      color: var(--text-color-3, #999);
    }
  }

  &__actions {
    margin-left: auto;
    flex-wrap: nowrap;

    .fs-icon {
      margin-right: 4px;
    }
  }

  &__tabs {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    margin-top: 8px;

    .ant-tabs-nav {
      flex: none;
      margin-bottom: 0;
    }

    .ant-tabs-content-holder,
    .ant-tabs-content,
    .ant-tabs-tabpane {
      display: flex;
      flex: 1;
      min-height: 0;
    }

    .ant-tabs-tabpane {
      flex-direction: column;
      // 各页签自己负责内容滚动，避免与内部表格叠加出双滚动条
      overflow: hidden;
    }
  }
}
</style>
