<template>
  <div v-if="passkeyEnabled && isPlus" class="oauth-icon-button" :class="{ pointer: passkeySupported }" @click="handlePasskeyLogin">
    <div><fs-icon icon="ion:finger-print-outline" :class="{ 'text-blue-600': passkeySupported, 'text-gray-400': !passkeySupported }" class="text-40" /></div>
    <div class="ellipsis title" :title="t('certd.auth.passkeyLogin')" :class="{ 'text-gray-400': !passkeySupported }">{{ t("certd.auth.passkeyLogin") }}</div>
  </div>
</template>

<script lang="ts" setup>
import { ref, computed, onMounted } from "vue";
import { useI18n } from "/@/locales";
import { useSettingStore } from "/@/store/settings";
import { notification } from "ant-design-vue";
import * as UserApi from "/src/store/user/api.user";
import { useUserStore } from "/src/store/user";
import { isPasskeyCancelledError, requestPasskeyAuthentication } from "/@/utils/util.passkey";

const { t } = useI18n();
const settingStore = useSettingStore();
const userStore = useUserStore();

const loading = ref(false);
const passkeySupported = ref(false);

const passkeyEnabled = computed(() => settingStore.sysPublic.passkeyEnabled);
const isPlus = computed(() => settingStore.isPlus);

const checkPasskeySupport = () => {
  passkeySupported.value = false;
  if (typeof window !== "undefined" && "credentials" in navigator && "PublicKeyCredential" in window) {
    passkeySupported.value = true;
  }
};

const handlePasskeyLogin = async () => {
  if (!passkeySupported.value) {
    notification.error({ message: t("certd.auth.passkeyNotSupported") });
    return;
  }

  loading.value = true;
  try {
    const options = await UserApi.generatePasskeyAuthenticationOptions();
    const proof = await requestPasskeyAuthentication(options);
    if (!proof) {
      throw new Error("Passkey认证失败");
    }

    const loginRes = await UserApi.loginByPasskey(proof);

    await userStore.onLoginSuccess(loginRes);
  } catch (e: any) {
    if (isPasskeyCancelledError(e)) {
      notification.info({ message: "已取消 Passkey 登录" });
      return;
    }
    console.error("Passkey登录失败:", e);
    notification.error({ message: e.message || "Passkey登录失败" });
  } finally {
    loading.value = false;
  }
};

onMounted(() => {
  checkPasskeySupport();
});
</script>
