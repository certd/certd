<template>
  <span ref="rootRef" class="cd-secret-plain-getter">
    <a-button class="ml-5" @click="showPlain">
      <fs-icon class="pointer" :icon="computedIcon" />
    </a-button>
  </span>
</template>
<script lang="tsx" setup>
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { notification } from "ant-design-vue";
import { useFormDialog } from "/@/use/use-dialog";
import { useI18n } from "/src/locales";
import PasskeyVerifyButton from "/@/components/passkey-verify-button/index.vue";
defineOptions({
  name: "SecretPlainGetter",
});

const props = defineProps<{
  modelValue?: string;
  accessId?: number;
  inputKey: string;
}>();

const emit = defineEmits(["update:modelValue"]);
const { t } = useI18n();
const showRef = ref(false);
const rootRef = ref<HTMLElement | null>(null);
const computedIcon = computed(() => {
  return showRef.value ? "ion:eye-outline" : "ion:eye-off-outline";
});
const accessApi: any = inject("accessApi");
const { openFormDialog } = useFormDialog();
const passkeyLoading = ref(false);
let closeVerifyDialog: (() => void) | null = null;
let boundInput: HTMLInputElement | HTMLTextAreaElement | null = null;
const passkeySupported = typeof window !== "undefined" && "PublicKeyCredential" in window && "credentials" in navigator;

function hasSecretAccess() {
  return accessApi?.HasSecretAccess?.() === true;
}

function findSecretInput() {
  const formItem = rootRef.value?.closest(".ant-form-item, .fs-form-item");
  return formItem?.querySelector("input, textarea") as HTMLInputElement | HTMLTextAreaElement | null;
}

function onSecretCopy(event: Event) {
  if (hasSecretAccess()) {
    return;
  }
  event.preventDefault();
  notification.warning({
    key: "access-secret-copy-locked",
    message: t("certd.access.secretCopyLocked"),
  });
}

function syncLockState() {
  const input = boundInput ?? findSecretInput();
  if (!input) {
    return;
  }
  const locked = !hasSecretAccess();
  input.readOnly = locked;
  input.classList.toggle("cd-secret-locked", locked);
  if (locked) {
    input.setAttribute("title", t("certd.access.secretLockedTip"));
  } else {
    input.removeAttribute("title");
  }
}

function bindInput() {
  const input = findSecretInput();
  if (boundInput === input) {
    syncLockState();
    return;
  }
  unbindInput();
  boundInput = input;
  if (!input) {
    return;
  }
  input.addEventListener("copy", onSecretCopy);
  input.addEventListener("cut", onSecretCopy);
  input.addEventListener("dragstart", onSecretCopy);
  syncLockState();
}

function unbindInput() {
  if (!boundInput) {
    return;
  }
  boundInput.removeEventListener("copy", onSecretCopy);
  boundInput.removeEventListener("cut", onSecretCopy);
  boundInput.removeEventListener("dragstart", onSecretCopy);
  boundInput = null;
}

onMounted(() => {
  nextTick(bindInput);
});

onBeforeUnmount(() => {
  unbindInput();
});

function base64UrlToUint8Array(value: string) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64), c => c.charCodeAt(0));
}

async function loadPlainSecret() {
  if (!props.accessId) {
    return;
  }
  const plain = await accessApi.GetSecretPlain(props.accessId, props.inputKey);
  emit("update:modelValue", plain);
  showRef.value = true;
  nextTick(syncLockState);
}

async function handlePasskeyVerify() {
  if (!passkeySupported) {
    notification.error({ message: "当前浏览器不支持 Passkey" });
    return;
  }
  passkeyLoading.value = true;
  try {
    const options = await accessApi.GeneratePasskeyAuthentication();
    const credential = await (navigator.credentials as any).get({
      publicKey: {
        challenge: base64UrlToUint8Array(options.challenge),
        rpId: options.rpId,
        allowCredentials: (options.allowCredentials || []).map((credential: any) => ({
          ...credential,
          id: base64UrlToUint8Array(credential.id),
        })),
        timeout: options.timeout || 60000,
        userVerification: "required",
      },
    });
    if (!credential) {
      throw new Error("Passkey 验证已取消");
    }
    await accessApi.VerifyPasskeySecretAccess(credential, options.challenge);
    await loadPlainSecret();
    notification.success({ message: "Passkey 验证成功" });
    // 直接关闭弹窗，避免被动态验证码的必填校验卡住
    closeVerifyDialog?.();
  } catch (e: any) {
    notification.error({ message: e.message || "Passkey 验证失败" });
  } finally {
    passkeyLoading.value = false;
  }
}

async function showPlain() {
  if (accessApi.HasSecretAccess()) {
    await loadPlainSecret();
    return;
  }

  const dialog = (await openFormDialog({
    title: "验证 2FA",
    wrapper: {
      width: 420,
      slots: {
        "form-body-bottom": () => {
          return <PasskeyVerifyButton loading={passkeyLoading.value} onClick={() => handlePasskeyVerify()} />;
        },
      },
    },
    initialForm: { verifyCode: "" },
    columns: {
      verifyCode: {
        title: "动态验证码",
        type: "text",
        form: {
          component: { placeholder: "请输入身份验证器中的 6 位验证码" },
          rules: [{ required: true, message: "请输入动态验证码" }],
          col: { span: 24 },
          helper: {
            render: () => {
              return (
                <div>
                  必须先开启
                  <a target="_blank" href="/#/cert/mine/security">
                    2FA验证
                  </a>
                  ，或使用下方 Passkey 验证
                </div>
              );
            },
          },
        },
      },
    },
    async onSubmit(form: any) {
      await accessApi.VerifySecretAccess(form.verifyCode);
      await loadPlainSecret();
    },
  })) as { close?: () => void } | undefined;
  closeVerifyDialog = () => dialog?.close?.();
}
</script>
<style lang="less">
.cd-secret-plain-getter {
  display: inline-flex;
  align-items: center;
}

.cd-secret-locked {
  background-color: var(--fn-color-fill-alter, #f5f5f5) !important;
  color: var(--fn-color-text-tertiary, rgba(0, 0, 0, 0.45)) !important;
  cursor: not-allowed !important;
}

body.dark .cd-secret-locked {
  background-color: #1b1815 !important;
  color: rgba(255, 255, 255, 0.45) !important;
}
</style>
