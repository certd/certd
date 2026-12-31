<template>
  <AConfigProvider :locale="antdvLocale" :theme="tokenTheme">
    <FnConfigProvider>
      <FsFormProvider>
        <contextHolder />
        <router-view />
      </FsFormProvider>
    </FnConfigProvider>
  </AConfigProvider>
</template>

<script lang="ts" setup>
import { computed, onMounted, onUnmounted, provide, Ref, ref } from "vue";
import { useRouter } from "vue-router";
import { refreshDatabaseRestoreStatus, RESTORE_STATUS_PATH, restoreSubmitting } from "/@/router/restore-status";
import { preferences, usePreferences } from "/@/vben/preferences";
import { useAntdDesignTokens } from "/@/vben/hooks";
import { Modal, theme, notification, message } from "ant-design-vue";
import AConfigProvider from "ant-design-vue/es/config-provider";
import { FnConfigProvider, type FnCrudOptions, installFnCrud } from "/@/components/table";
import { useFnAntdvUi } from "/@/components/table/theme/antdv";
import { antdvLocale } from "./locales/antdv";
import { setI18nLanguage } from "/@/locales";
import { mitter } from "./utils/util.mitt";
defineOptions({
  name: "App",
});

const router = useRouter();
let restoreStatusTimer: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  restoreStatusTimer = setInterval(async () => {
    if (router.currentRoute.value.path === RESTORE_STATUS_PATH || restoreSubmitting.value) {
      return;
    }
    const running = await refreshDatabaseRestoreStatus().catch(() => false);
    if (running && !restoreSubmitting.value && router.currentRoute.value.path !== RESTORE_STATUS_PATH) {
      await router.replace(RESTORE_STATUS_PATH).catch(() => undefined);
    }
  }, 3000);
});
onUnmounted(() => clearInterval(restoreStatusTimer));

const [modal, contextHolder] = Modal.useModal();
provide("modal", modal);
mitter.on("getModal", (event: any) => {
  event.ModalRef = modal;
});

const locale = preferences.app.locale;
setI18nLanguage(locale);

const { isDark } = usePreferences();
const { tokens } = useAntdDesignTokens();
const fnCrudOptions: Partial<FnCrudOptions> = {
  table: { density: "compact", size: 13 },
};
useFnAntdvUi({ theme: tokens, notification, message });
installFnCrud({ commonOptions: () => fnCrudOptions });

const tokenTheme = computed(() => {
  const algorithm = isDark.value ? [theme.darkAlgorithm] : [theme.defaultAlgorithm];

  // antd 紧凑模式算法
  if (preferences.app.compact) {
    algorithm.push(theme.compactAlgorithm);
  }

  return {
    algorithm,
    token: tokens,
  };
});
</script>
