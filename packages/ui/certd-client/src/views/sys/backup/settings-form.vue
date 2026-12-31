<template>
  <a-form class="backup-settings-form sys-settings-db-backup" layout="vertical">
    <div class="db-backup-section-title">{{ t("certd.sys.settings.dbBackup.backupSettingsSection") }}</div>
    <a-form-item :label="t('certd.sys.settings.dbBackup.backupDir')">
      <a-input v-model:value="scheduleForm.backupDir" :placeholder="t('certd.sys.settings.dbBackup.dirPlaceholder')" />
      <div class="helper">{{ t("certd.sys.settings.dbBackup.dirHelper") }}</div>
      <div class="db-backup-resolved-path">
        {{ t("certd.sys.settings.dbBackup.resolvedDir") }}: <span class="path-value">{{ scheduleForm.resolvedDir || "-" }}</span>
      </div>
    </a-form-item>
    <a-form-item :label="t('certd.sys.settings.dbBackup.filePrefix')">
      <a-input v-model:value="scheduleForm.filePrefix" />
    </a-form-item>
    <a-form-item :label="t('certd.sys.settings.dbBackup.withUpload')">
      <a-switch v-model:checked="scheduleForm.withUpload" />
      <span class="helper ml-2">{{ t("certd.sys.settings.dbBackup.withUploadHelper") }}</span>
    </a-form-item>
    <a-form-item :label="t('certd.sys.settings.dbBackup.encryptionMethod')">
      <a-radio-group v-model:value="scheduleForm.encryption">
        <a-radio value="none">{{ t("certd.sys.settings.dbBackup.encryptionNone") }}</a-radio>
        <a-radio value="password">{{ t("certd.sys.settings.dbBackup.encryptionPassword") }}</a-radio>
        <a-radio value="key">{{ t("certd.sys.settings.dbBackup.encryptionKey") }}</a-radio>
      </a-radio-group>
      <div class="helper">{{ t("certd.sys.settings.dbBackup.encryptionMethodHelper") }}</div>
    </a-form-item>
    <a-form-item v-if="scheduleForm.encryption === 'key'" :label="t('certd.sys.settings.dbBackup.backupKey')" required>
      <a-textarea v-model:value="scheduleForm.backupKey" class="db-backup-pem-input" :rows="4" spellcheck="false" :placeholder="t('certd.sys.settings.dbBackup.backupKeyPlaceholder')" />
      <div class="db-backup-key-actions">
        <a-button size="small" :loading="keyGenerating" @click="emit('generateKey')">{{ t("certd.sys.settings.dbBackup.generateBackupKey") }}</a-button>
        <span class="helper">{{ t("certd.sys.settings.dbBackup.backupKeyHelper") }}</span>
      </div>
    </a-form-item>
    <a-alert
      v-if="scheduleForm.encryption === 'password' && scheduleForm.backupPasswordInvalid"
      class="mb-2"
      type="error"
      show-icon
      :message="t('certd.sys.settings.dbBackup.schedulePasswordInvalidTitle')"
      :description="t('certd.sys.settings.dbBackup.schedulePasswordInvalidDesc')"
    />
    <a-form-item v-if="scheduleForm.encryption === 'password'" :label="t('certd.sys.settings.dbBackup.backupPassword')" required>
      <a-input-password
        v-model:value="scheduleForm.backupPassword"
        autocomplete="new-password"
        :placeholder="
          scheduleForm.hasBackupPassword && !scheduleForm.backupPasswordInvalid ? t('certd.sys.settings.dbBackup.schedulePasswordKeepPlaceholder') : t('certd.sys.settings.dbBackup.encryptionPasswordRequired')
        "
      />
      <div class="db-backup-key-actions">
        <a-button size="small" @click="emit('generatePassword')">{{ t("certd.sys.settings.dbBackup.generateRandomPassword") }}</a-button>
        <span class="helper">{{ t("certd.sys.settings.dbBackup.generateRandomPasswordHelper") }}</span>
      </div>
      <div class="helper">{{ t("certd.sys.settings.dbBackup.schedulePasswordHelper") }}</div>
      <div v-if="scheduleForm.backupPassword" class="helper">{{ t("certd.sys.settings.dbBackup.passwordStrength", { strength: strengthLabel }) }}</div>
      <a-alert v-if="scheduleForm.backupPassword && schedulePasswordStrength !== 'strong'" class="mt-2" type="warning" show-icon :message="t('certd.sys.settings.dbBackup.weakPasswordWarning')" />
    </a-form-item>
    <div class="db-backup-section-title db-backup-schedule-section">{{ t("certd.sys.settings.dbBackup.scheduleSettingsSection") }}</div>
    <a-form-item :label="t('certd.sys.settings.dbBackup.scheduleEnabled')">
      <a-switch v-model:checked="scheduleForm.scheduleEnabled" :aria-label="t('certd.sys.settings.dbBackup.scheduleEnabled')" />
    </a-form-item>
    <template v-if="scheduleForm.scheduleEnabled">
      <a-form-item :label="t('certd.sys.settings.dbBackup.scheduleCron')" required>
        <CronEditor v-model="scheduleForm.cron" />
        <div class="helper">{{ t("certd.sys.settings.dbBackup.scheduleCronHelper") }}</div>
      </a-form-item>
      <a-form-item :label="t('certd.sys.settings.dbBackup.scheduleRetainDays')">
        <a-input-number v-model:value="scheduleForm.retainDays" :min="0" :precision="0" />
        <div class="helper">{{ t("certd.sys.settings.dbBackup.scheduleRetainDaysHelper") }}</div>
      </a-form-item>
      <a-form-item :label="t('certd.sys.settings.dbBackup.scheduleMaxBackupCount')">
        <a-input-number v-model:value="scheduleForm.maxBackupCount" :min="0" :precision="0" />
        <div class="helper">{{ t("certd.sys.settings.dbBackup.scheduleMaxBackupCountHelper") }}</div>
      </a-form-item>
    </template>
    <div class="db-backup-section-title db-backup-schedule-section">{{ t("certd.sys.settings.dbBackup.remoteStorage") }}</div>
    <a-form-item :label="t('certd.sys.settings.dbBackup.remoteUpload')">
      <a-switch :checked="scheduleForm.remote !== null" @change="toggleRemote" />
      <div class="helper">{{ t("certd.sys.settings.dbBackup.remoteUploadHelper") }}</div>
    </a-form-item>
    <template v-if="scheduleForm.remote">
      <a-form-item :label="t('certd.sys.settings.dbBackup.remoteType')" required>
        <a-select v-model:value="scheduleForm.remote.type" :options="remoteTypes" @change="setRemoteAccess(null)" />
      </a-form-item>
      <a-form-item :label="t('certd.sys.settings.dbBackup.remoteAccess')" required>
        <AccessSelector :key="scheduleForm.remote.type" :model-value="scheduleForm.remote.accessId" :type="scheduleForm.remote.type" from="sys" @update:model-value="setRemoteAccess" />
      </a-form-item>
      <a-form-item :label="t('certd.sys.settings.dbBackup.remoteDir')" required>
        <a-input v-model:value="scheduleForm.remote.dir" placeholder="certd_backup" />
      </a-form-item>
      <a-form-item :label="t('certd.sys.settings.dbBackup.remoteMaxBackupCount')">
        <a-input-number v-model:value="scheduleForm.remote.maxBackupCount" :min="0" :precision="0" :placeholder="'0'" />
        <div class="helper">{{ t("certd.sys.settings.dbBackup.remoteMaxBackupCountHelper") }}</div>
      </a-form-item>
    </template>
  </a-form>
</template>

<script setup lang="ts">
import { useI18n } from "/src/locales";
import CronEditor from "/@/components/cron-editor/index.vue";
import AccessSelector from "/@/views/certd/access/access-selector/index.vue";
import type { DbBackupRemote, DbBackupSchedule } from "./api";

defineProps<{
  keyGenerating: boolean;
  schedulePasswordStrength: "" | "weak" | "medium" | "strong";
  strengthLabel: string;
}>();

const scheduleForm = defineModel<DbBackupSchedule & { backupPassword: string; scheduleEnabled: boolean }>({ required: true });
const emit = defineEmits<{
  generateKey: [];
  generatePassword: [];
}>();

const { t } = useI18n();

const remoteTypes: Array<{ label: string; value: DbBackupRemote["type"] }> = [
  { label: "MinIO / S3", value: "s3" },
  { label: "SFTP", value: "sftp" },
  { label: "Alibaba Cloud OSS", value: "alioss" },
  { label: "Tencent Cloud COS", value: "tencentcos" },
  { label: "Qiniu Kodo", value: "qiniuoss" },
];

function toggleRemote(enabled: boolean) {
  if (enabled) {
    scheduleForm.value.remote = { type: "s3", accessId: null, dir: "certd_backup", maxBackupCount: 0 };
  } else {
    scheduleForm.value.remote = null;
  }
}

function setRemoteAccess(id: number | string | null) {
  if (scheduleForm.value.remote) {
    scheduleForm.value.remote.accessId = id ? Number(id) : null;
  }
}
</script>
