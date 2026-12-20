<template>
  <div class="rsa-key-generator">
    <a-textarea :value="value" :rows="4" :placeholder="placeholder" :allow-clear="!disabled" :disabled="disabled" @update:value="handleValueChange" />
    <div class="rsa-key-generator-toolbar">
      <fs-button :loading="generating" :disabled="disabled" type="primary" text="生成加密用RSA密钥对" icon="ion:key-outline" @click="openGenerateDialog" />
      <a-button :disabled="disabled || !value" @click="openVerifyDialog">校验加密公私钥匹配</a-button>
    </div>
    <a-modal v-model:open="generateVisible" title="生成备份加密RSA密钥对" :confirm-loading="generating" ok-text="生成" cancel-text="取消" @ok="handleGenerate">
      <a-form layout="vertical">
        <a-form-item label="密钥长度">
          <a-select v-model:value="keySize" :options="keySizeOptions" />
        </a-form-item>
        <a-form-item label="私钥保护口令（可选）">
          <a-input-password v-model:value="passphrase" placeholder="留空则不加密私钥" autocomplete="new-password" />
          <div class="rsa-key-generator-hint">填写后生成的私钥会使用 AES-256-CBC 口令保护；口令不会上传保存，请自行牢记</div>
        </a-form-item>
      </a-form>
    </a-modal>
    <a-modal v-model:open="resultVisible" title="加密密钥对已生成，请立即保存私钥" width="760px" :footer="null" @after-close="clearGeneratedPrivateKey">
      <a-alert type="warning" show-icon message="该密钥对仅用于加密/解密备份文件，不用于签名校验。私钥仅显示一次，服务器不会保存；关闭页面后将无法再次查看，请立即下载并离线妥善保管。" />
      <div v-if="resultProtected" class="rsa-key-generator-result-tip">该私钥已使用你设置的口令保护，恢复备份时需要同时提供该口令。</div>
      <a-textarea class="rsa-key-generator-private" :value="generatedPrivateKey" :rows="16" readonly spellcheck="false" />
      <a-space class="rsa-key-generator-result-actions mt-2" :size="8">
        <a-button type="primary" @click="downloadPrivateKey">下载私钥文件</a-button>
        <a-button @click="copyPrivateKey">复制私钥</a-button>
        <a-button @click="closeResultDialog">我已保存，关闭</a-button>
      </a-space>
    </a-modal>
    <a-modal v-model:open="verifyVisible" title="校验公钥与私钥是否匹配" :confirm-loading="verifying" ok-text="校验" cancel-text="取消" @ok="handleVerify">
      <a-form layout="vertical">
        <a-form-item label="加密私钥（仅用于本次公私钥匹配校验，不会保存或记录）">
          <a-textarea v-model:value="verifyPrivateKey" :rows="8" placeholder="粘贴RSA私钥PEM" spellcheck="false" />
        </a-form-item>
        <a-form-item label="私钥保护口令（可选）">
          <a-input-password v-model:value="verifyPassphrase" placeholder="私钥未加密或无需口令时留空" autocomplete="off" />
        </a-form-item>
      </a-form>
    </a-modal>
  </div>
</template>

<script setup lang="ts">
import { request } from "/@/api/service";
import { ref } from "vue";
import { notification } from "ant-design-vue";
import forge from "node-forge";
import dayjs from "dayjs";

defineOptions({
  name: "RsaKeyGenerator",
});

type RsaKeyGeneratorProps = {
  value?: string;
  placeholder?: string;
  disabled?: boolean;
  verifyUrl?: string;
  recordUrl?: string;
};

const props = defineProps<RsaKeyGeneratorProps>();
const emit = defineEmits<{
  "update:value": [value: string];
}>();

const generateVisible = ref(false);
const resultVisible = ref(false);
const generating = ref(false);
const verifyVisible = ref(false);
const verifying = ref(false);
const verifyPrivateKey = ref("");
const verifyPassphrase = ref("");
const keySize = ref(4096);
const passphrase = ref("");
const generatedPrivateKey = ref("");
const resultProtected = ref(false);

const keySizeOptions = [
  { label: "RSA 2048（兼容）", value: 2048 },
  { label: "RSA 3072", value: 3072 },
  { label: "RSA 4096（推荐）", value: 4096 },
];

function handleValueChange(value: string) {
  emit("update:value", value);
}

function openGenerateDialog() {
  if (props.disabled) {
    return;
  }
  passphrase.value = "";
  generateVisible.value = true;
}

function openVerifyDialog() {
  if (props.disabled || !props.value) {
    return;
  }
  verifyPrivateKey.value = "";
  verifyPassphrase.value = "";
  verifyVisible.value = true;
}

async function handleVerify() {
  if (verifying.value) {
    return;
  }
  if (!verifyPrivateKey.value.trim()) {
    notification.warning({ message: "请输入私钥" });
    return;
  }
  verifying.value = true;
  try {
    const matched = verifyRsaKeyPairLocally(props.value || "", verifyPrivateKey.value, verifyPassphrase.value || "");
    if (matched) {
      notification.success({ message: "公钥与私钥匹配校验通过" });
      verifyVisible.value = false;
    } else {
      notification.error({ message: "公钥与私钥不匹配" });
    }
  } catch (e: any) {
    notification.error({ message: e?.message || "公私钥校验失败" });
  } finally {
    verifyPrivateKey.value = "";
    verifyPassphrase.value = "";
    verifying.value = false;
  }
}

function verifyRsaKeyPairLocally(publicKeyPem: string, privateKeyPem: string, passphrase: string) {
  const publicKeyText = publicKeyPem.trim();
  const privateKeyText = privateKeyPem.trim();
  if (!publicKeyText) {
    throw new Error("请先填写公钥");
  }
  if (!privateKeyText) {
    throw new Error("请输入私钥");
  }
  const publicKey: any = forge.pki.publicKeyFromPem(publicKeyText);
  let privateKey: any;
  if (privateKeyText.includes("ENCRYPTED PRIVATE KEY")) {
    privateKey = forge.pki.decryptRsaPrivateKey(privateKeyText, passphrase);
  } else if (privateKeyText.includes("BEGIN RSA PRIVATE KEY") && privateKeyText.includes("Proc-Type: 4,ENCRYPTED")) {
    privateKey = forge.pki.decryptRsaPrivateKey(privateKeyText, passphrase);
  } else {
    privateKey = forge.pki.privateKeyFromPem(privateKeyText);
  }
  if (!privateKey) {
    throw new Error("私钥格式无效、口令错误或无法读取");
  }
  const matched = publicKey?.n?.equals(privateKey.n) && publicKey?.e?.equals(privateKey.e);
  return Boolean(matched);
}

function generateRsaKeyPair(keySizeValue: number, protectPassphrase: string): Promise<{ publicKey: string; privateKey: string }> {
  return new Promise((resolve, reject) => {
    forge.pki.rsa.generateKeyPair({ bits: keySizeValue }, (err: any, keypair: any) => {
      if (err) {
        reject(err);
        return;
      }
      try {
        const publicKey = forge.pki.publicKeyToPem(keypair.publicKey);
        let privateKey: string;
        if (protectPassphrase) {
          privateKey = forge.pki.encryptRsaPrivateKey(keypair.privateKey, protectPassphrase, { algorithm: "aes256" });
        } else {
          privateKey = forge.pki.privateKeyToPem(keypair.privateKey);
        }
        resolve({ publicKey, privateKey });
      } catch (e) {
        reject(e);
      }
    });
  });
}

async function handleGenerate() {
  if (generating.value) {
    return;
  }
  const protectPassphrase = passphrase.value || "";
  generating.value = true;
  try {
    const res = await generateRsaKeyPair(keySize.value, protectPassphrase);
    emit("update:value", res.publicKey);
    generatedPrivateKey.value = res.privateKey;
    resultProtected.value = Boolean(protectPassphrase);
    passphrase.value = "";
    generateVisible.value = false;
    resultVisible.value = true;
    if (props.recordUrl) {
      void recordPublicKeyAsync(res.publicKey);
    }
  } catch (e: any) {
    notification.error({ message: e?.message || "生成密钥对失败" });
  } finally {
    passphrase.value = "";
    generating.value = false;
  }
}

async function recordPublicKeyAsync(publicKey: string) {
  try {
    await request({
      url: props.recordUrl,
      method: "post",
      data: {
        publicKey,
        remark: `自动生成：${dayjs().format("YYYY-MM-DD HH:mm:ss")}`,
      },
      showErrorNotify: false,
    });
  } catch (e: any) {
    notification.warning({ message: `公钥记录到公钥管理失败：${e?.message || e}` });
  }
}

function clearGeneratedPrivateKey() {
  generatedPrivateKey.value = "";
  resultProtected.value = false;
}

function closeResultDialog() {
  resultVisible.value = false;
  clearGeneratedPrivateKey();
}

function downloadPrivateKey() {
  const blob = new Blob([generatedPrivateKey.value], { type: "application/x-pem-file" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  const date = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  link.href = url;
  link.download = `certd_db_backup_private_${date}.pem`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  notification.success({ message: "私钥文件已下载，请妥善离线保管" });
}

async function copyPrivateKey() {
  try {
    await navigator.clipboard.writeText(generatedPrivateKey.value);
    notification.success({ message: "私钥已复制，请妥善保管" });
  } catch (e) {
    notification.error({ message: "复制失败，请手动选择文本复制" });
  }
}
</script>

<style lang="less">
.rsa-key-generator {
  .rsa-key-generator-toolbar {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
  }

  .rsa-key-generator-hint {
    color: rgba(0, 0, 0, 0.45);
    font-size: 12px;
  }

  .rsa-key-generator-result-tip {
    margin: 12px 0;
    color: #d46b08;
  }

  .rsa-key-generator-private {
    margin-top: 12px;
    font-family: monospace;
  }
}

body.dark .rsa-key-generator {
  .rsa-key-generator-hint {
    color: rgba(255, 255, 255, 0.45);
  }

  .rsa-key-generator-result-tip {
    color: #ffc069;
  }
}
</style>
