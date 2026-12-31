<template>
  <div class="oauth-callback-page">
    <div class="oauth-callback-content">
      <div v-if="binding" class="oauth-callback-title">
        <div>将 {{ binding.type }} 账号 {{ binding.nickName }}（{{ binding.openId }}）绑定到 Certd 账号 {{ binding.username }}。</div>
        <div v-if="binding.replacing">确认后，原第三方账号将无法登录此 Certd 账号。</div>
        <div v-else>如果此 Certd 账号已有同类型绑定，确认后会替换它。</div>
        <a-button class="w-full mt-10" type="primary" @click="confirmBinding">{{ binding.replacing ? "确认更换绑定" : "确认绑定" }}</a-button>
        <a-button v-if="canVerifyPasskey" class="w-full mt-10" :loading="verifyingPasskey" @click="confirmWithPasskey">用 Passkey 确认</a-button>
        <router-link to="/cert/mine/user-profile">取消</router-link>
      </div>
      <div v-else-if="!bindRequired" class="oauth-callback-title">
        <span v-if="!error">登录中...</span>
        <span v-else>{{ error }}</span>
      </div>
      <div v-else class="oauth-callback-title mt-10">
        <div>第三方（{{ oauthType }}）登录成功，您还未绑定账号，请选择</div>

        <div class="mt-10">
          <a-button v-if="!userStore.isLogined" class="w-full mt-10" type="primary" @click="goBindUser">绑定已有账号</a-button>
          <a-button v-else class="w-full mt-10" type="primary" @click="doBindCurrent">绑定当前登录账号({{ userStore.getUserInfo.username }} - {{ userStore.getUserInfo.nickName }})</a-button>
          <a-button v-if="canCreateAccount" class="w-full mt-10" type="primary" @click="autoRegister">创建新账号绑定</a-button>
        </div>

        <div class="w-full mt-10">
          <router-link to="/login" class="w-full mt-10" type="primary">返回登录页</router-link>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted } from "vue";
import * as api from "./api";
import { useRoute, useRouter } from "vue-router";
import { useUserStore } from "/@/store/user";
import { notification } from "ant-design-vue";
import { useSettingStore } from "/@/store/settings";
import { inviteUtils } from "/@/utils/util.invite";
import { useFormDialog } from "/@/use/use-dialog";
import { buildPasskeyAuthenticationPublicKey, isPasskeyCancelledError, serializePasskeyAuthenticationCredential } from "/@/utils/util.passkey";

const route = useRoute();
const router = useRouter();
const settingStore = useSettingStore();
const oauthType = route.params.type as string;
const validationCode = route.query.validationCode as string;
const forType = route.query.forType as string;
const error = ref(route.query.error as string);
const userStore = useUserStore();
const { openFormDialog } = useFormDialog();
const binding = ref<Awaited<ReturnType<typeof api.GetBindInfo>>>();
const verifyingPasskey = ref(false);
const canVerifyPasskey = settingStore.sysPublic.passkeyEnabled && "PublicKeyCredential" in window && "credentials" in navigator;
const canCreateAccount = settingStore.sysPublic.registerEnabled || !!inviteUtils.getRegisterToken();

const bindRequired = ref(false);
const bindCode = ref("");

async function handleOauthToken() {
  //处理第三方登录回调
  const res = await api.OauthToken(oauthType, validationCode);
  if (res.token) {
    await userStore.onLoginSuccess(res);
    return;
  }
  if (res.bindRequired) {
    //需要绑定
    bindCode.value = res.validationCode;
    //如果开启了自动注册，默认自动注册账号
    if (settingStore.sysPublic.oauthAutoRegister) {
      await autoRegister();
    } else {
      bindRequired.value = true;
    }
  }
}

async function doBindCurrent() {
  binding.value = await api.GetBindInfo(validationCode);
}

async function confirmBinding() {
  await openFormDialog({
    title: binding.value?.replacing ? "更换第三方账号绑定" : "绑定第三方账号",
    columns: {
      password: {
        title: "当前密码",
        type: "password",
        form: {
          col: { span: 24 },
          component: { autocomplete: "current-password" },
          rules: [{ required: true, message: "请输入当前登录密码" }],
        },
      },
    },
    async onSubmit(form: { password: string }) {
      await finishBinding({ password: form.password });
    },
  });
}

async function finishBinding(proof: Parameters<typeof api.BindUser>[1]) {
  await api.BindUser(validationCode, proof);
  notification.success({ message: "绑定成功" });
  await router.replace("/cert/mine/user-profile");
}

async function confirmWithPasskey() {
  verifyingPasskey.value = true;
  try {
    const options = await api.GetBindPasskeyOptions(validationCode);
    const publicKey = buildPasskeyAuthenticationPublicKey(options);
    const credential = await navigator.credentials.get({ publicKey });
    if (credential) {
      await finishBinding({ passkey: { credential: serializePasskeyAuthenticationCredential(credential), challenge: options.challenge } });
    }
  } catch (e) {
    if (isPasskeyCancelledError(e)) {
      notification.info({ message: "已取消 Passkey 验证" });
    } else {
      notification.error({ message: e instanceof Error ? e.message : "Passkey 验证失败" });
    }
  } finally {
    verifyingPasskey.value = false;
  }
}

onMounted(async () => {
  if (error.value) {
    return;
  }

  try {
    if (forType === "bind") {
      await doBindCurrent();
      return;
    }
    await handleOauthToken();
  } catch (e) {
    error.value = e instanceof Error ? e.message : "第三方授权处理失败，请重新发起授权";
  }
});

async function goBindUser() {
  //绑定已有账号
  router.replace({
    path: "/login",
    query: {
      bindCode: bindCode.value,
      oauthType,
    },
  });
}

async function autoRegister() {
  //自动注册账号
  const inviteCode = inviteUtils.get();
  const inviteToken = inviteUtils.getRegisterToken();
  const res = await api.AutoRegister(oauthType, bindCode.value, inviteCode, inviteToken);
  if (inviteCode) {
    inviteUtils.clear();
  }
  if (inviteToken) {
    inviteUtils.clearRegisterToken();
  }
  await userStore.onLoginSuccess(res);
}
</script>
<style lang="less">
.oauth-callback-page {
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 16px;
  width: 100%;
  .oauth-callback-content {
    display: flex;
    justify-content: center;
    align-items: center;
    gap: 16px;
    padding: 16px;
    border-radius: 16px;
    box-shadow: 0 0 16px rgba(0, 0, 0, 0.1);
    width: 500px;
    max-width: 90%;
    margin: 0 auto;
    margin-top: 50px;
    margin-bottom: 100px;
    min-height: 200px;

    .oauth-callback-title {
      font-size: 16px;
      font-weight: 500;
    }
  }
}
</style>
