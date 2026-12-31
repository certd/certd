<template>
  <span ref="rootRef" class="cd-secret-plain-getter">
    <a-button class="ml-5" @click="showPlain">
      <fs-icon class="pointer" :icon="computedIcon" />
    </a-button>
  </span>
</template>
<script lang="ts" setup>
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { notification } from "ant-design-vue";
import { useStepUp } from "/@/use/use-step-up";
import { useI18n } from "/src/locales";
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
const { openStepUp } = useStepUp();
let boundInput: HTMLInputElement | HTMLTextAreaElement | null = null;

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

async function loadPlainSecret() {
  if (!props.accessId) {
    return;
  }
  const plain = await accessApi.GetSecretPlain(props.accessId, props.inputKey);
  emit("update:modelValue", plain);
  showRef.value = true;
  nextTick(syncLockState);
}

async function showPlain() {
  await openStepUp("验证 2FA", undefined, loadPlainSecret, undefined, false);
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
