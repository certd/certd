<template>
  <a-form class="backup-credential-form" layout="vertical">
    <a-form-item v-if="encryption === 'password'" :label="t('certd.sys.settings.dbBackup.zipPassword')">
      <a-input-password :value="credential.password" autocomplete="off" :placeholder="t('certd.sys.settings.dbBackup.zipPasswordPlaceholder')" @update:value="updatePassword" />
    </a-form-item>
    <template v-else-if="encryption === 'key'">
      <a-form-item :label="t('certd.sys.settings.dbBackup.privateKey')">
        <a-textarea :value="credential.privateKey" class="db-backup-pem-input" :rows="5" spellcheck="false" :placeholder="t('certd.sys.settings.dbBackup.privateKeyPlaceholder')" @update:value="updatePrivateKey" />
      </a-form-item>
      <a-form-item :label="t('certd.sys.settings.dbBackup.privateKeyPassphrase')">
        <a-input-password :value="credential.privateKeyPassphrase" autocomplete="off" :placeholder="t('certd.sys.settings.dbBackup.privateKeyPassphrasePlaceholder')" @update:value="updatePrivateKeyPassphrase" />
      </a-form-item>
    </template>
    <div class="helper">{{ t("certd.sys.settings.dbBackup.credentialServerHint") }}</div>
  </a-form>
</template>

<script setup lang="ts">
import { useI18n } from "/src/locales";
import type { DbBackupCredentialOptions } from "./api";

defineOptions({
  name: "BackupCredentialForm",
});

const props = defineProps<{
  encryption?: "plain" | "password" | "key";
  credential: DbBackupCredentialOptions;
}>();

const emit = defineEmits<{
  (e: "update:credential", value: DbBackupCredentialOptions): void;
}>();

const { t } = useI18n();

function updateField(field: "password" | "privateKey" | "privateKeyPassphrase", value: string) {
  emit("update:credential", { ...props.credential, [field]: value });
}

function updatePassword(value: string) {
  updateField("password", value);
}

function updatePrivateKey(value: string) {
  updateField("privateKey", value);
}

function updatePrivateKeyPassphrase(value: string) {
  updateField("privateKeyPassphrase", value);
}
</script>

<style lang="less">
.backup-credential-form {
  width: 100%;
}
</style>
