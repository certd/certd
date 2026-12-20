<template>
  <div class="sys-settings-form sys-settings-db-backup">
    <a-alert class="mb-4" type="info" show-icon :message="t('certd.sys.settings.dbBackup.pageTip')" />

    <div class="db-backup-dir-panel">
      <div class="db-backup-toolbar">
        <div class="db-backup-dir-box">
          <span class="db-backup-dir-label">{{ t("certd.sys.settings.dbBackup.dirLabel") }}</span>
          <a-input v-model:value="backupDir" class="db-backup-dir-input" :placeholder="t('certd.sys.settings.dbBackup.dirPlaceholder')" @press-enter="onApplyDir" />
          <a-button :loading="loading" @click="onApplyDir">{{ t("certd.sys.settings.dbBackup.applyDir") }}</a-button>
        </div>
        <div class="db-backup-actions">
          <a-button type="primary" @click="openBackupDialog">{{ t("certd.sys.settings.dbBackup.manualBackup") }}</a-button>
          <a-button @click="openSigningKeyDialog">{{ t("certd.sys.settings.dbBackup.signingKeys") }}</a-button>
          <a-button :loading="loading" @click="loadFiles">{{ t("certd.sys.settings.dbBackup.refresh") }}</a-button>
        </div>
      </div>
      <div class="helper db-backup-dir-helper">{{ t("certd.sys.settings.dbBackup.dirHelper") }}</div>
      <div class="db-backup-resolved-path">
        {{ t("certd.sys.settings.dbBackup.resolvedDir") }}: <span class="path-value">{{ resolvedDir || "-" }}</span>
      </div>
    </div>

    <div class="db-backup-list-head">
      <span class="db-backup-list-title">{{ t("certd.sys.settings.dbBackup.fileCount", { count: files.length }) }}</span>
      <span class="db-backup-list-tip">{{ t("certd.sys.settings.dbBackup.clickCardTip") }}</span>
    </div>
    <a-spin :spinning="loading">
      <div v-if="files.length" class="db-backup-card-grid">
        <div v-for="file in files" :key="file.name" class="db-backup-file-card" tabindex="0" @click="openRestoreDialog(file)" @keyup.enter="openRestoreDialog(file)">
          <div class="db-backup-card-head">
            <div class="db-backup-card-icon" :class="'is-' + getFileEncryption(file)">
              <fs-icon :icon="getFileEncryptionIcon(file)" />
            </div>
            <div class="db-backup-card-title" :title="file.name">{{ file.name }}</div>
            <a-tag class="db-backup-card-tag" :color="getFileEncryptionColor(file)">{{ getFileEncryptionLabel(file) }}</a-tag>
          </div>
          <div v-if="file.filenameModified" class="db-backup-card-warning">
            <fs-icon icon="ion:warning-outline" />
            <span>{{ t("certd.sys.settings.dbBackup.filenameModifiedHint") }}</span>
          </div>
          <div class="db-backup-card-meta">
            <div class="db-backup-card-meta-row">
              <span class="meta-label">{{ t("certd.sys.settings.dbBackup.fileSize") }}</span>
              <span class="meta-value">{{ formatSize(file.size) }}</span>
            </div>
            <div class="db-backup-card-meta-row">
              <span class="meta-label">{{ t("certd.sys.settings.dbBackup.fileMtime") }}</span>
              <span class="meta-value">{{ formatTime(file.mtime) }}</span>
            </div>
            <div class="db-backup-card-meta-row">
              <span class="meta-label">{{ t("certd.sys.settings.dbBackup.encryption") }}</span>
              <span class="meta-value">{{ getFileEncryptionLabel(file) }}</span>
            </div>
            <div class="db-backup-card-meta-row">
              <span class="meta-label">{{ t("certd.sys.settings.dbBackup.backupSource") }}</span>
              <a-tag class="db-backup-source-tag" :color="getFileBackupSourceColor(file)">{{ getFileBackupSourceLabel(file) }}</a-tag>
            </div>
            <div class="db-backup-card-meta-row">
              <span class="meta-label">{{ t("certd.sys.settings.dbBackup.signatureSource") }}</span>
              <a-tag class="db-backup-source-tag" :color="getFileSourceColor(file)">{{ getFileSourceLabel(file) }}</a-tag>
            </div>
          </div>
          <div class="db-backup-card-footer">
            <span class="db-backup-card-tip">{{ t("certd.sys.settings.dbBackup.clickCardTip") }}</span>
            <div class="db-backup-card-actions">
              <a-button v-if="canExportBackup(file)" size="small" :loading="exportingFile === file.name" @click.stop="onExportBackupFile(file)">
                {{ t("certd.sys.settings.dbBackup.exportEncrypted") }}
              </a-button>
              <a-button danger size="small" @click.stop="onDeleteBackupFile(file)">{{ t("certd.sys.settings.dbBackup.deleteFile") }}</a-button>
              <a-button type="primary" size="small" @click.stop="openRestoreDialog(file)">{{ t("certd.sys.settings.dbBackup.openPreview") }}</a-button>
            </div>
          </div>
        </div>
      </div>
      <a-empty v-else class="db-backup-empty" :description="t('certd.sys.settings.dbBackup.noBackupFiles')" />
    </a-spin>

    <a-modal
      v-model:open="backupModalOpen"
      :title="t('certd.sys.settings.dbBackup.manualBackupTitle')"
      :confirm-loading="backupRunning"
      :ok-text="t('certd.sys.settings.dbBackup.startBackup')"
      :cancel-text="t('certd.common.cancel')"
      width="720px"
      @ok="submitBackup"
    >
      <a-form layout="vertical">
        <a-form-item :label="t('certd.sys.settings.dbBackup.backupDir')">
          <span class="path-value">{{ resolvedDir || backupDir }}</span>
        </a-form-item>
        <a-form-item :label="t('certd.sys.settings.dbBackup.filePrefix')">
          <a-input v-model:value="backupForm.filePrefix" />
        </a-form-item>
        <a-form-item :label="t('certd.sys.settings.dbBackup.withUpload')">
          <a-switch v-model:checked="backupForm.withUpload" />
          <span class="helper ml-2">{{ t("certd.sys.settings.dbBackup.withUploadHelper") }}</span>
        </a-form-item>
        <a-form-item :label="t('certd.sys.settings.dbBackup.zipPassword')">
          <a-input-password v-model:value="backupForm.backupPassword" autocomplete="new-password" :placeholder="t('certd.sys.settings.dbBackup.zipPasswordPlaceholder')" />
          <div class="helper">{{ t("certd.sys.settings.dbBackup.zipPasswordHelper") }}</div>
        </a-form-item>
        <a-form-item :label="t('certd.sys.settings.dbBackup.rsaPublicKey')">
          <RsaKeyGenerator v-model:value="backupForm.backupKey" verify-url="/sys/settings/db-backup/verifyKeyPair" />
          <div class="helper">{{ t("certd.sys.settings.dbBackup.rsaPublicKeyHelper") }}</div>
        </a-form-item>
        <a-form-item :label="t('certd.sys.settings.dbBackup.pgDumpPath')">
          <a-input v-model:value="backupForm.pgDumpPath" :placeholder="t('certd.sys.settings.dbBackup.pgDumpPathPlaceholder')" />
        </a-form-item>
        <a-form-item :label="t('certd.sys.settings.dbBackup.allowMysqlEngineCheckFailure')">
          <a-switch v-model:checked="backupForm.allowMysqlEngineCheckFailure" />
          <span class="helper ml-2">{{ t("certd.sys.settings.dbBackup.allowMysqlEngineCheckFailureHelper") }}</span>
        </a-form-item>
        <a-form-item :label="t('certd.sys.settings.dbBackup.retainDays')">
          <a-input-number v-model:value="backupForm.retainDays" :min="0" :precision="0" class="db-backup-number-input" />
          <div class="helper">{{ t("certd.sys.settings.dbBackup.retainDaysHelper") }}</div>
        </a-form-item>
      </a-form>
    </a-modal>

    <a-modal v-model:open="signingKeyModalOpen" :title="t('certd.sys.settings.dbBackup.signingKeysTitle')" width="760px" :footer="null">
      <div class="db-backup-signing-content">
        <a-spin :spinning="signingKeysLoading">
          <template v-if="signingKeys.local">
            <div class="db-backup-section-title">{{ t("certd.sys.settings.dbBackup.localSigningKey") }}</div>
            <a-descriptions class="db-backup-descriptions" bordered :column="2" size="small">
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.keyId')">
                <span class="path-value">{{ signingKeys.local.keyId }}</span>
              </a-descriptions-item>
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.signer')">{{ signingKeys.local.signer }}</a-descriptions-item>
            </a-descriptions>
            <a-textarea class="mt-2" :value="signingKeys.local.publicKeyPem" :rows="5" readonly spellcheck="false" />
            <div class="db-backup-signing-actions">
              <a-button size="small" @click="copyPublicKey(signingKeys.local.publicKeyPem)">{{ t("certd.sys.settings.dbBackup.copyPublicKey") }}</a-button>
              <a-button size="small" @click="downloadPublicKey(signingKeys.local)">{{ t("certd.sys.settings.dbBackup.exportPublicKey") }}</a-button>
            </div>
            <div class="helper db-backup-signing-helper">{{ t("certd.sys.settings.dbBackup.localSigningKeyHelper") }}</div>
          </template>
          <a-alert v-else class="mb-4" type="info" show-icon :message="t('certd.sys.settings.dbBackup.localSigningKeyNotGenerated')" />

          <div class="db-backup-section-title">{{ t("certd.sys.settings.dbBackup.trustedSigningKeys") }} ({{ signingKeys.imported.length }})</div>
          <div v-if="signingKeys.imported.length" class="db-backup-trusted-key-list">
            <div v-for="item in signingKeys.imported" :key="item.keyId" class="db-backup-trusted-key-item">
              <div class="trusted-key-meta">
                <div class="trusted-key-id">{{ item.keyId }}</div>
                <template v-if="editingTrustedKeyId === item.keyId">
                  <div class="trusted-key-remark-edit">
                    <a-input
                      v-model:value="editingTrustedKeyRemark"
                      size="small"
                      :maxlength="200"
                      :placeholder="t('certd.sys.settings.dbBackup.importSigningKeyRemarkPlaceholder')"
                      @press-enter="onSaveTrustedKeyRemark(item)"
                    />
                    <a-button type="primary" size="small" @click="onSaveTrustedKeyRemark(item)">{{ t("certd.sys.settings.dbBackup.saveRemark") }}</a-button>
                    <a-button size="small" @click="cancelEditTrustedKeyRemark">{{ t("certd.sys.settings.dbBackup.cancelRemark") }}</a-button>
                  </div>
                </template>
                <template v-else>
                  <div class="trusted-key-signer">
                    {{ item.signer }}
                    <span v-if="item.remark"> · {{ item.remark }}</span>
                    <span v-else class="trusted-key-no-remark"> · {{ t("certd.sys.settings.dbBackup.noRemark") }}</span>
                  </div>
                </template>
              </div>
              <div v-if="editingTrustedKeyId !== item.keyId" class="trusted-key-actions">
                <a-button size="small" @click="startEditTrustedKeyRemark(item)">{{ t("certd.sys.settings.dbBackup.editRemark") }}</a-button>
                <a-button danger size="small" @click="onDeleteTrustedKey(item)">{{ t("common.delete") }}</a-button>
              </div>
            </div>
          </div>
          <a-empty v-else :description="t('certd.sys.settings.dbBackup.noTrustedSigningKeys')" />

          <div class="db-backup-section-title">{{ t("certd.sys.settings.dbBackup.importSigningKeyTitle") }}</div>
          <a-textarea v-model:value="importPublicKey" :rows="5" spellcheck="false" :placeholder="t('certd.sys.settings.dbBackup.importSigningKeyPlaceholder')" />
          <a-input v-model:value="importPublicKeyRemark" class="mt-2" :maxlength="200" show-count :placeholder="t('certd.sys.settings.dbBackup.importSigningKeyRemarkPlaceholder')" />
          <div class="helper db-backup-signing-helper">{{ t("certd.sys.settings.dbBackup.importSigningKeyHelper") }}</div>
          <div class="db-backup-signing-actions">
            <a-button type="primary" :loading="signingKeyImporting" @click="onImportTrustedKey">{{ t("certd.sys.settings.dbBackup.importSigningKey") }}</a-button>
          </div>
        </a-spin>
      </div>
    </a-modal>

    <a-modal v-model:open="restoreModalOpen" :title="t('certd.sys.settings.dbBackup.restoreTitle', { name: restoreFile?.name || '' })" width="880px" :footer="null" :mask-closable="false" @cancel="closeRestoreModal">
      <div class="db-backup-restore-content">
        <a-spin :spinning="restoreLoading">
          <div v-if="restoreLoading" class="db-backup-restore-loading">{{ t("certd.sys.settings.dbBackup.previewing") }}</div>

          <template v-else-if="restoreNeedEncryption === 'password'">
            <a-alert class="mb-4" type="warning" show-icon :message="t('certd.sys.settings.dbBackup.detectedPasswordEncryption')" :description="t('certd.sys.settings.dbBackup.detectedPasswordEncryptionDesc')" />
            <a-form layout="vertical">
              <a-form-item :label="t('certd.sys.settings.dbBackup.zipPassword')">
                <a-input-password v-model:value="restoreCreds.password" autocomplete="off" :placeholder="t('certd.sys.settings.dbBackup.zipPasswordPlaceholder')" />
              </a-form-item>
              <a-form-item>
                <a-button type="primary" :loading="restoreLoading" @click="runPreview">{{ t("certd.sys.settings.dbBackup.decryptPreview") }}</a-button>
                <a-button class="ml-2" @click="closeRestoreModal">{{ t("certd.common.cancel") }}</a-button>
              </a-form-item>
            </a-form>
          </template>

          <template v-else-if="restoreNeedEncryption === 'key'">
            <a-alert class="mb-4" type="warning" show-icon :message="t('certd.sys.settings.dbBackup.detectedKeyEncryption')" :description="t('certd.sys.settings.dbBackup.detectedKeyEncryptionDesc')" />
            <a-form layout="vertical">
              <a-form-item :label="t('certd.sys.settings.dbBackup.privateKey')">
                <a-textarea v-model:value="restoreCreds.privateKey" :rows="6" spellcheck="false" :placeholder="t('certd.sys.settings.dbBackup.privateKeyPlaceholder')" />
                <div class="helper">{{ t("certd.sys.settings.dbBackup.privateKeyHelper") }}</div>
              </a-form-item>
              <a-form-item :label="t('certd.sys.settings.dbBackup.privateKeyPassphrase')">
                <a-input-password v-model:value="restoreCreds.privateKeyPassphrase" autocomplete="off" :placeholder="t('certd.sys.settings.dbBackup.privateKeyPassphrasePlaceholder')" />
              </a-form-item>
              <a-form-item>
                <a-button type="primary" :loading="restoreLoading" @click="runPreview">{{ t("certd.sys.settings.dbBackup.decryptPreview") }}</a-button>
                <a-button class="ml-2" @click="closeRestoreModal">{{ t("certd.common.cancel") }}</a-button>
              </a-form-item>
            </a-form>
          </template>

          <template v-else-if="restorePreview">
            <a-alert
              v-if="restorePreview.filenameModified"
              class="mb-4"
              type="warning"
              show-icon
              :message="t('certd.sys.settings.dbBackup.filenameModifiedTitle')"
              :description="t('certd.sys.settings.dbBackup.filenameModifiedDesc')"
            />
            <template v-if="untrustedSignature">
              <a-alert class="mb-4" type="warning" show-icon :message="t('certd.sys.settings.dbBackup.untrustedKeyTitle')" :description="t('certd.sys.settings.dbBackup.untrustedKeyDesc')" />
              <div class="db-backup-untrusted-panel">
                <div class="db-backup-section-title">{{ t("certd.sys.settings.dbBackup.untrustedKeyInfo") }}</div>
                <a-descriptions class="db-backup-descriptions" bordered :column="2" size="small">
                  <a-descriptions-item :label="t('certd.sys.settings.dbBackup.keyId')">
                    <span class="path-value">{{ untrustedSignature.keyId || "-" }}</span>
                  </a-descriptions-item>
                  <a-descriptions-item :label="t('certd.sys.settings.dbBackup.signer')">{{ untrustedSignature.signer || "-" }}</a-descriptions-item>
                  <a-descriptions-item :label="t('certd.sys.settings.dbBackup.instanceId')">{{ untrustedSignature.instanceId || "-" }}</a-descriptions-item>
                </a-descriptions>
                <template v-if="untrustedSignature.publicKeyPem">
                  <a-textarea class="mt-2" :value="untrustedSignature.publicKeyPem" :rows="4" readonly spellcheck="false" />
                  <a-input v-model:value="trustKeyRemark" class="mt-2" :maxlength="200" :placeholder="t('certd.sys.settings.dbBackup.trustKeyRemarkPlaceholder')" />
                  <div class="db-backup-untrusted-actions">
                    <span v-if="trustCountdown > 0" class="trust-countdown">{{ t("certd.sys.settings.dbBackup.trustCountdown", { seconds: trustCountdown }) }}</span>
                    <a-button type="primary" :disabled="trustCountdown > 0" :loading="trustKeyAdding" @click="onTrustUntrustedKey">{{ t("certd.sys.settings.dbBackup.addTrustedKey") }}</a-button>
                  </div>
                </template>
                <div v-else class="helper">{{ t("certd.sys.settings.dbBackup.untrustedKeyMissing") }}</div>
              </div>
            </template>
            <div class="db-backup-preview-header">
              <a-tag :color="encryptionColor">{{ encryptionLabel }}</a-tag>
              <span class="file-name">{{ restoreFile?.name }}</span>
            </div>
            <a-descriptions class="db-backup-descriptions" bordered :column="2" size="small">
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.databaseType')">{{ databaseTypeLabel }}</a-descriptions-item>
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.createdAt')">{{ formatTime(manifest?.created_at) }}</a-descriptions-item>
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.certdVersion')">{{ manifest?.certd_version || "-" }}</a-descriptions-item>
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.certdCommit')">{{ manifest?.certd_commit || "-" }}</a-descriptions-item>
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.backupSource')">{{ backupSourceLabel }}</a-descriptions-item>
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.encryption')">{{ encryptionLabel }}</a-descriptions-item>
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.databaseFile')">{{ restorePreview.databaseFile || "-" }}</a-descriptions-item>
            </a-descriptions>

            <template v-if="summary">
              <div class="db-backup-section-title">{{ t("certd.sys.settings.dbBackup.summaryTitle") }}</div>
              <a-descriptions class="db-backup-descriptions" bordered :column="2" size="small">
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.systemMode')">{{ adminModeLabel }}</a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.databaseVersion')">{{ summary.database_version || "-" }}</a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.userCount')">{{ formatCount(summary.user_count) }} / {{ formatCount(summary.user_enabled_count) }}</a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.projectCount')">{{ formatCount(summary.project_count) }} / {{ formatCount(summary.project_enabled_count) }}</a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.pipelineCount')">{{ formatCount(summary.pipeline_count) }} / {{ formatCount(summary.pipeline_enabled_count) }}</a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.lastPipelineSuccessTime')">{{ formatTime(summary.last_pipeline_success_time) }}</a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.certCount')">{{ formatCount(summary.cert_count) }}</a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.certStatusCount')">
                  {{ t("certd.sys.settings.dbBackup.certActive") }} {{ formatCount(summary.cert_active_count) }} / {{ t("certd.sys.settings.dbBackup.certInactive") }} {{ formatCount(summary.cert_inactive_count) }} /
                  {{ t("certd.sys.settings.dbBackup.certRevoked") }} {{ formatCount(summary.cert_revoked_count) }}
                </a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.certExpiring30d')">{{ formatCount(summary.cert_expiring_30d_count) }}</a-descriptions-item>
              </a-descriptions>
            </template>

            <div class="db-backup-section-title">{{ t("certd.sys.settings.dbBackup.archiveFiles") }}</div>
            <a-table class="db-backup-preview-files" :columns="previewFileColumns" :data-source="previewFiles" :pagination="false" row-key="name" size="small">
              <template #bodyCell="{ column, record }">
                <template v-if="column.key === 'name'">
                  <span class="file-name">{{ record.name }}</span>
                </template>
                <template v-else-if="column.key === 'size'">
                  <span>{{ formatSize(record.size) }}</span>
                </template>
              </template>
            </a-table>

            <div class="db-backup-upload-option">
              <div class="db-backup-upload-option-title">{{ t("certd.sys.settings.dbBackup.uploadRestoreTitle") }}</div>
              <a-switch v-model:checked="overwriteUploads" />
              <span class="db-backup-upload-option-label">{{ t("certd.sys.settings.dbBackup.overwriteUploads") }}</span>
              <div class="helper">{{ t("certd.sys.settings.dbBackup.uploadRestoreHelper") }}</div>
            </div>
            <a-alert class="mt-4" type="error" show-icon :message="t('certd.sys.settings.dbBackup.restoreWarningTitle')" :description="t('certd.sys.settings.dbBackup.restoreWarningDesc')" />
            <div class="db-backup-restore-actions">
              <a-button @click="closeRestoreModal">{{ t("certd.common.cancel") }}</a-button>
              <a-button type="primary" danger :loading="restoreRunning" :disabled="untrustedSignature != null" @click="confirmRestore">{{ t("certd.sys.settings.dbBackup.confirmRestore") }}</a-button>
            </div>
          </template>

          <template v-else>
            <a-empty :description="t('certd.sys.settings.dbBackup.previewEmpty')" />
            <div class="db-backup-restore-actions">
              <a-button @click="closeRestoreModal">{{ t("certd.common.cancel") }}</a-button>
              <a-button type="primary" :loading="restoreLoading" @click="runPreview">{{ t("certd.sys.settings.dbBackup.retryPreview") }}</a-button>
            </div>
          </template>
        </a-spin>
      </div>
    </a-modal>
  </div>
</template>

<script setup lang="tsx">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import { Modal, notification } from "ant-design-vue";
import { useI18n } from "/src/locales";
import RsaKeyGenerator from "/@/components/plugins/common/rsa-key-generator.vue";
import { useStepUp } from "/@/views/sys/local-ca/use-step-up";
import { getSecretAccessToken } from "/@/views/certd/access/api";
import * as api from "./api";

defineOptions({
  name: "SettingDbBackup",
});

const { t } = useI18n();
const { openStepUp } = useStepUp();

const DIR_STORAGE_KEY = "certd_db_backup_dir";
const backupDir = ref(localStorage.getItem(DIR_STORAGE_KEY) || "certd_backup");
const activeDir = ref(backupDir.value);
const resolvedDir = ref("");
const loading = ref(false);
const files = ref<api.DbBackupFileItem[]>([]);

async function loadFiles() {
  loading.value = true;
  try {
    const res = await api.ListDbBackupFiles(activeDir.value);
    resolvedDir.value = res?.resolvedDir || res?.dir || "";
    files.value = res?.files || [];
    localStorage.setItem(DIR_STORAGE_KEY, activeDir.value);
  } catch (e: any) {
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.listFailed") });
  } finally {
    loading.value = false;
  }
}

function onApplyDir() {
  activeDir.value = String(backupDir.value || "").trim() || "certd_backup";
  backupDir.value = activeDir.value;
  loadFiles();
}

function formatSize(size: number) {
  if (size == null) {
    return "-";
  }
  if (size < 1024) {
    return `${size} B`;
  }
  if (size < 1024 * 1024) {
    return `${(size / 1024).toFixed(2)} KB`;
  }
  if (size < 1024 * 1024 * 1024) {
    return `${(size / 1024 / 1024).toFixed(2)} MB`;
  }
  return `${(size / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatTime(value: any) {
  if (!value) {
    return "-";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value);
  }
  return date.toLocaleString();
}

function getFileEncryption(file: api.DbBackupFileItem) {
  return file.encryption || "unknown";
}

function getFileEncryptionLabel(file: api.DbBackupFileItem) {
  const encryption = getFileEncryption(file);
  if (encryption === "key") {
    return t("certd.sys.settings.dbBackup.encryptionKey");
  }
  if (encryption === "password") {
    return t("certd.sys.settings.dbBackup.encryptionPassword");
  }
  if (encryption === "none") {
    return t("certd.sys.settings.dbBackup.encryptionPlain");
  }
  return t("certd.sys.settings.dbBackup.encryptionUnknown");
}

function getFileEncryptionColor(file: api.DbBackupFileItem) {
  const encryption = getFileEncryption(file);
  if (encryption === "key") {
    return "green";
  }
  if (encryption === "password") {
    return "purple";
  }
  if (encryption === "none") {
    return "orange";
  }
  return "default";
}

function getFileEncryptionIcon(file: api.DbBackupFileItem) {
  const encryption = getFileEncryption(file);
  if (encryption === "key") {
    return "ion:key-outline";
  }
  if (encryption === "password") {
    return "ion:lock-closed-outline";
  }
  if (encryption === "none") {
    return "ion:document-text-outline";
  }
  return "ion:alert-circle-outline";
}

function getFileSource(file: api.DbBackupFileItem) {
  return file.source || "unknown";
}

function getFileSourceLabel(file: api.DbBackupFileItem) {
  const source = getFileSource(file);
  if (source === "local") {
    return t("certd.sys.settings.dbBackup.sourceLocal");
  }
  if (source === "trusted") {
    return t("certd.sys.settings.dbBackup.sourceTrusted");
  }
  return t("certd.sys.settings.dbBackup.sourceUnknown");
}

function getFileSourceColor(file: api.DbBackupFileItem) {
  const source = getFileSource(file);
  if (source === "local") {
    return "green";
  }
  if (source === "trusted") {
    return "blue";
  }
  return "default";
}

function getFileBackupSource(file: api.DbBackupFileItem) {
  return file.backupSource || null;
}

function getFileBackupSourceLabel(file: api.DbBackupFileItem) {
  const source = getFileBackupSource(file);
  if (source === "pipeline") {
    return t("certd.sys.settings.dbBackup.sourcePipeline");
  }
  if (source === "manual") {
    return t("certd.sys.settings.dbBackup.sourceManual");
  }
  if (source === "prerestore") {
    return t("certd.sys.settings.dbBackup.sourcePrerestore");
  }
  return t("certd.sys.settings.dbBackup.sourceUnknown");
}

function getFileBackupSourceColor(file: api.DbBackupFileItem) {
  const source = getFileBackupSource(file);
  if (source === "pipeline") {
    return "blue";
  }
  if (source === "manual") {
    return "cyan";
  }
  if (source === "prerestore") {
    return "gold";
  }
  return "default";
}

function canExportBackup(file: api.DbBackupFileItem) {
  const encryption = getFileEncryption(file);
  return encryption === "password" || encryption === "key";
}

const exportingFile = ref("");

function renderBackupConfirmContent(file: api.DbBackupFileItem, desc: string) {
  return (
    <div class="sys-settings-db-backup">
      <div class="db-backup-confirm-info">
        <div class="db-backup-confirm-desc">{desc}</div>
        <div class="db-backup-confirm-row">
          <span class="confirm-label">{t("certd.sys.settings.dbBackup.fileName")}</span>
          <span class="confirm-value path-value">{file.name}</span>
        </div>
        <div class="db-backup-confirm-row">
          <span class="confirm-label">{t("certd.sys.settings.dbBackup.fileSize")}</span>
          <span class="confirm-value">{formatSize(file.size)}</span>
        </div>
        <div class="db-backup-confirm-row">
          <span class="confirm-label">{t("certd.sys.settings.dbBackup.fileMtime")}</span>
          <span class="confirm-value">{formatTime(file.mtime)}</span>
        </div>
        <div class="db-backup-confirm-row">
          <span class="confirm-label">{t("certd.sys.settings.dbBackup.encryption")}</span>
          <span class="confirm-value">{getFileEncryptionLabel(file)}</span>
        </div>
        <div class="db-backup-confirm-row">
          <span class="confirm-label">{t("certd.sys.settings.dbBackup.backupSource")}</span>
          <span class="confirm-value">{getFileBackupSourceLabel(file)}</span>
        </div>
        <div class="db-backup-confirm-row">
          <span class="confirm-label">{t("certd.sys.settings.dbBackup.signatureSource")}</span>
          <span class="confirm-value">{getFileSourceLabel(file)}</span>
        </div>
      </div>
    </div>
  );
}

function onDeleteBackupFile(file: api.DbBackupFileItem) {
  Modal.confirm({
    title: t("certd.sys.settings.dbBackup.deleteConfirmTitle"),
    content: renderBackupConfirmContent(file, t("certd.sys.settings.dbBackup.deleteConfirmDesc")),
    okText: t("certd.sys.settings.dbBackup.deleteFile"),
    cancelText: t("certd.common.cancel"),
    okButtonProps: { danger: true },
    onOk: async () => {
      await openStepUp(t("certd.sys.settings.dbBackup.deleteStepUpTitle"), t("certd.sys.settings.dbBackup.deleteStepUpDesc"), async () => {
        try {
          const verifyToken = getSecretAccessToken();
          await api.DeleteDbBackupFile({ dir: activeDir.value, filename: file.name, verifyToken });
          notification.success({ message: t("certd.sys.settings.dbBackup.deleteSuccess", { filename: file.name }) });
          await loadFiles();
        } catch (e: any) {
          notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.deleteFailed") });
        }
      });
    },
  });
}

function onExportBackupFile(file: api.DbBackupFileItem) {
  if (!canExportBackup(file)) {
    return;
  }
  Modal.confirm({
    title: t("certd.sys.settings.dbBackup.exportConfirmTitle"),
    content: renderBackupConfirmContent(file, t("certd.sys.settings.dbBackup.exportConfirmContent")),
    okText: t("certd.sys.settings.dbBackup.exportEncrypted"),
    cancelText: t("certd.common.cancel"),
    async onOk() {
      exportingFile.value = file.name;
      try {
        const res: any = await api.DownloadDbBackupFile({ dir: activeDir.value, filename: file.name });
        const data = res?.data ?? res;
        const blob = data instanceof Blob ? data : new Blob([data]);
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = file.name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
        notification.success({ message: t("certd.sys.settings.dbBackup.exportSuccess", { filename: file.name }) });
      } catch (e: any) {
        notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.exportFailed") });
      } finally {
        exportingFile.value = "";
      }
    },
  });
}

const backupModalOpen = ref(false);
const backupRunning = ref(false);
const backupForm = reactive({
  filePrefix: "Certd_db_backup",
  withUpload: true,
  backupPassword: "",
  backupKey: "",
  pgDumpPath: "",
  allowMysqlEngineCheckFailure: false,
  retainDays: null as number | null,
});

function openBackupDialog() {
  backupModalOpen.value = true;
}

function getEncryptionModeLabel(mode?: string) {
  if (mode === "key") {
    return t("certd.sys.settings.dbBackup.encryptionKey");
  }
  if (mode === "password") {
    return t("certd.sys.settings.dbBackup.encryptionPassword");
  }
  if (mode === "none") {
    return t("certd.sys.settings.dbBackup.encryptionPlain");
  }
  return "-";
}

async function executeBackup(allowPlaintext: boolean) {
  const doBackup = async () => {
    backupRunning.value = true;
    try {
      const verifyToken = getSecretAccessToken();
      const res = await api.RunDbBackup({
        dir: activeDir.value,
        filePrefix: backupForm.filePrefix,
        withUpload: backupForm.withUpload,
        backupPassword: backupForm.backupPassword || undefined,
        backupKey: backupForm.backupKey || undefined,
        retainDays: backupForm.retainDays == null ? undefined : backupForm.retainDays,
        pgDumpPath: backupForm.pgDumpPath || undefined,
        allowMysqlEngineCheckFailure: backupForm.allowMysqlEngineCheckFailure,
        allowPlaintext,
        verifyToken,
      });
      notification.success({
        message: t("certd.sys.settings.dbBackup.backupSuccessWithMode", {
          filename: res.filename,
          mode: getEncryptionModeLabel(res.encryption),
        }),
        duration: 6,
      });
      backupModalOpen.value = false;
      backupForm.backupPassword = "";
      await loadFiles();
    } catch (e: any) {
      notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.backupFailed") });
    } finally {
      backupRunning.value = false;
    }
  };
  await openStepUp(t("certd.sys.settings.dbBackup.backupStepUpTitle"), t("certd.sys.settings.dbBackup.backupStepUpDesc"), doBackup);
}

async function submitBackup() {
  const hasEncryption = Boolean(backupForm.backupPassword || backupForm.backupKey.trim());
  if (!hasEncryption) {
    Modal.confirm({
      title: t("certd.sys.settings.dbBackup.plaintextConfirmTitle"),
      content: t("certd.sys.settings.dbBackup.plaintextConfirmContent"),
      okText: t("certd.sys.settings.dbBackup.startBackup"),
      cancelText: t("certd.common.cancel"),
      okButtonProps: { danger: true },
      async onOk() {
        await executeBackup(true);
      },
    });
    return;
  }
  await executeBackup(false);
}

const restoreModalOpen = ref(false);
const restoreFile = ref<api.DbBackupFileItem | null>(null);
const restoreLoading = ref(false);
const restoreRunning = ref(false);
const restorePreview = ref<api.DbBackupPreviewResult | null>(null);
const restoreNeedEncryption = ref<"password" | "key" | null>(null);
const restoreCreds = reactive({
  password: "",
  privateKey: "",
  privateKeyPassphrase: "",
});
const overwriteUploads = ref(false);
const trustKeyRemark = ref("");
const trustKeyAdding = ref(false);
const trustCountdown = ref(0);
let trustCountdownTimer: ReturnType<typeof setInterval> | null = null;

const manifest = computed(() => restorePreview.value?.manifest || null);
const untrustedSignature = computed(() => {
  const signature = restorePreview.value?.signature;
  if (signature && signature.status === "untrusted") {
    return signature;
  }
  return null;
});

function clearTrustCountdown() {
  if (trustCountdownTimer) {
    clearInterval(trustCountdownTimer);
    trustCountdownTimer = null;
  }
  trustCountdown.value = 0;
}

function startTrustCountdown(seconds = 5) {
  clearTrustCountdown();
  trustCountdown.value = seconds;
  trustCountdownTimer = setInterval(() => {
    trustCountdown.value -= 1;
    if (trustCountdown.value <= 0) {
      clearTrustCountdown();
    }
  }, 1000);
}
const summary = computed(() => manifest.value?.database_summary || null);
const previewFiles = computed(() => manifest.value?.files || []);

const previewFileColumns = computed(() => [
  { title: t("certd.sys.settings.dbBackup.fileName"), dataIndex: "name", key: "name" },
  { title: t("certd.sys.settings.dbBackup.fileSize"), dataIndex: "size", key: "size" },
]);

const databaseTypeLabel = computed(() => {
  const type = manifest.value?.database_type;
  if (type === "sqlite") {
    return "SQLite";
  }
  if (type === "mysql") {
    return "MySQL";
  }
  if (type === "mariadb") {
    return "MariaDB";
  }
  if (type === "postgres") {
    return "PostgreSQL";
  }
  return type || "-";
});

const backupSourceLabel = computed(() => {
  const source = manifest.value?.backup_source;
  if (source === "pipeline") {
    return t("certd.sys.settings.dbBackup.sourcePipeline");
  }
  if (source === "manual") {
    return t("certd.sys.settings.dbBackup.sourceManual");
  }
  if (source === "prerestore") {
    return t("certd.sys.settings.dbBackup.sourcePrerestore");
  }
  return "-";
});

const encryptionLabel = computed(() => {
  const encryption = restorePreview.value?.encryption;
  if (encryption === "key") {
    return t("certd.sys.settings.dbBackup.encryptionKey");
  }
  if (encryption === "password") {
    return t("certd.sys.settings.dbBackup.encryptionPassword");
  }
  return t("certd.sys.settings.dbBackup.encryptionPlain");
});

const encryptionColor = computed(() => {
  const encryption = restorePreview.value?.encryption;
  if (encryption === "key") {
    return "green";
  }
  if (encryption === "password") {
    return "purple";
  }
  return "orange";
});

const adminModeLabel = computed(() => {
  const mode = summary.value?.admin_mode;
  if (mode === "enterprise") {
    return t("certd.sys.settings.dbBackup.modeEnterprise");
  }
  if (mode === "saas") {
    return t("certd.sys.settings.dbBackup.modeSaas");
  }
  return "-";
});

function formatCount(value: any) {
  return value == null ? "-" : String(value);
}

function resetRestoreState() {
  restorePreview.value = null;
  restoreNeedEncryption.value = null;
  restoreCreds.password = "";
  restoreCreds.privateKey = "";
  restoreCreds.privateKeyPassphrase = "";
  overwriteUploads.value = false;
  trustKeyRemark.value = "";
  clearTrustCountdown();
}

function closeRestoreModal() {
  restoreModalOpen.value = false;
  restoreRunning.value = false;
  restoreLoading.value = false;
  restoreFile.value = null;
  resetRestoreState();
}

async function openRestoreDialog(record: api.DbBackupFileItem) {
  restoreFile.value = record;
  resetRestoreState();
  restoreModalOpen.value = true;
  await runPreview();
}

async function runPreview() {
  if (!restoreFile.value) {
    return;
  }
  restoreLoading.value = true;
  try {
    const res = await api.PreviewDbBackup({
      dir: activeDir.value,
      filename: restoreFile.value.name,
      password: restoreCreds.password || undefined,
      privateKey: restoreCreds.privateKey || undefined,
      privateKeyPassphrase: restoreCreds.privateKeyPassphrase || undefined,
    });
    if (res?.needCredential) {
      restoreNeedEncryption.value = res.encryption === "key" ? "key" : "password";
      restorePreview.value = null;
      return;
    }
    restoreNeedEncryption.value = null;
    restorePreview.value = res;
    if (res.signature?.status === "untrusted") {
      startTrustCountdown(5);
    } else {
      clearTrustCountdown();
    }
    if (res.signatureSource && restoreFile.value) {
      restoreFile.value.source = res.signatureSource;
      const target = files.value.find(item => item.name === restoreFile.value?.name);
      if (target) {
        target.source = res.signatureSource;
      }
    }
  } catch (e: any) {
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.previewFailed") });
  } finally {
    restoreLoading.value = false;
  }
}

async function onTrustUntrustedKey() {
  const publicKey = untrustedSignature.value?.publicKeyPem;
  if (!publicKey) {
    return;
  }
  const remark = trustKeyRemark.value.trim();
  const doAdd = async () => {
    trustKeyAdding.value = true;
    try {
      const verifyToken = getSecretAccessToken();
      await api.ImportDbBackupSigningKey({ publicKey, remark, verifyToken });
      trustKeyRemark.value = "";
      notification.success({ message: t("certd.sys.settings.dbBackup.trustKeyAdded") });
      await runPreview();
    } catch (e: any) {
      notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.trustKeyAddFailed") });
    } finally {
      trustKeyAdding.value = false;
    }
  };
  await openStepUp(t("certd.sys.settings.dbBackup.signingKeyStepUpTitle"), t("certd.sys.settings.dbBackup.signingKeyStepUpDesc"), doAdd);
}

async function confirmRestore() {
  if (!restoreFile.value || !restorePreview.value) {
    return;
  }
  const filename = restoreFile.value.name;
  const doRestore = async () => {
    restoreRunning.value = true;
    try {
      const verifyToken = getSecretAccessToken();
      const res = await api.RestoreDbBackup({
        dir: activeDir.value,
        filename,
        password: restoreCreds.password || undefined,
        privateKey: restoreCreds.privateKey || undefined,
        privateKeyPassphrase: restoreCreds.privateKeyPassphrase || undefined,
        overwriteUploads: overwriteUploads.value,
        verifyToken,
      });
      notification.success({
        message: res?.message || t("certd.sys.settings.dbBackup.restoreSuccess"),
        duration: 8,
      });
      closeRestoreModal();
      await loadFiles();
    } finally {
      restoreRunning.value = false;
    }
  };
  await openStepUp(t("certd.sys.settings.dbBackup.restoreStepUpTitle"), t("certd.sys.settings.dbBackup.restoreStepUpDesc"), doRestore);
}

const signingKeyModalOpen = ref(false);
const signingKeysLoading = ref(false);
const signingKeyImporting = ref(false);
const importPublicKey = ref("");
const importPublicKeyRemark = ref("");
const editingTrustedKeyId = ref("");
const editingTrustedKeyRemark = ref("");
const signingKeys = reactive<{
  local: api.DbBackupSigningKeyInfo | null;
  imported: api.DbBackupSigningKeyInfo[];
}>({
  local: null,
  imported: [],
});

function applySigningKeysResult(res: api.DbBackupSigningKeysResult) {
  signingKeys.local = res?.local || null;
  signingKeys.imported = res?.imported || [];
}

async function loadSigningKeys() {
  signingKeysLoading.value = true;
  try {
    const res = await api.GetDbBackupSigningKeys();
    applySigningKeysResult(res);
  } catch (e: any) {
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.signingKeysLoadFailed") });
  } finally {
    signingKeysLoading.value = false;
  }
}

async function openSigningKeyDialog() {
  signingKeyModalOpen.value = true;
  importPublicKey.value = "";
  importPublicKeyRemark.value = "";
  cancelEditTrustedKeyRemark();
  await loadSigningKeys();
}

async function copyPublicKey(publicKeyPem: string) {
  try {
    if (!navigator.clipboard?.writeText) {
      notification.warning({ message: t("certd.sys.settings.dbBackup.copyFailed") });
      return;
    }
    await navigator.clipboard.writeText(publicKeyPem);
    notification.success({ message: t("certd.sys.settings.dbBackup.publicKeyCopied") });
  } catch (e: any) {
    notification.warning({ message: t("certd.sys.settings.dbBackup.copyFailed") });
  }
}

function downloadPublicKey(key: api.DbBackupSigningKeyInfo) {
  const blob = new Blob([key.publicKeyPem], { type: "application/x-pem-file" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `certd-backup-signing-${key.keyId}.pub.pem`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

async function onImportTrustedKey() {
  const publicKey = importPublicKey.value.trim();
  if (!publicKey) {
    notification.warning({ message: t("certd.sys.settings.dbBackup.importSigningKeyPlaceholder") });
    return;
  }
  const remark = importPublicKeyRemark.value.trim();
  const doImport = async () => {
    signingKeyImporting.value = true;
    try {
      const verifyToken = getSecretAccessToken();
      const res = await api.ImportDbBackupSigningKey({ publicKey, remark, verifyToken });
      applySigningKeysResult(res);
      importPublicKey.value = "";
      importPublicKeyRemark.value = "";
      notification.success({ message: t("certd.sys.settings.dbBackup.signingKeyImportSuccess") });
    } catch (e: any) {
      notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.signingKeyImportFailed") });
    } finally {
      signingKeyImporting.value = false;
    }
  };
  await openStepUp(t("certd.sys.settings.dbBackup.signingKeyStepUpTitle"), t("certd.sys.settings.dbBackup.signingKeyStepUpDesc"), doImport);
}

function startEditTrustedKeyRemark(item: api.DbBackupSigningKeyInfo) {
  editingTrustedKeyId.value = item.keyId;
  editingTrustedKeyRemark.value = item.remark || "";
}

function cancelEditTrustedKeyRemark() {
  editingTrustedKeyId.value = "";
  editingTrustedKeyRemark.value = "";
}

async function onSaveTrustedKeyRemark(item: api.DbBackupSigningKeyInfo) {
  const remark = editingTrustedKeyRemark.value.trim();
  const doSave = async () => {
    try {
      const verifyToken = getSecretAccessToken();
      const res = await api.UpdateDbBackupSigningKeyRemark({ keyId: item.keyId, remark, verifyToken });
      applySigningKeysResult(res);
      cancelEditTrustedKeyRemark();
      notification.success({ message: t("certd.sys.settings.dbBackup.signingKeyRemarkUpdated") });
    } catch (e: any) {
      notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.signingKeyRemarkUpdateFailed") });
    }
  };
  await openStepUp(t("certd.sys.settings.dbBackup.signingKeyStepUpTitle"), t("certd.sys.settings.dbBackup.signingKeyStepUpDesc"), doSave);
}

function onDeleteTrustedKey(item: api.DbBackupSigningKeyInfo) {
  Modal.confirm({
    title: t("certd.sys.settings.dbBackup.signingKeyDeleteTitle"),
    content: t("certd.sys.settings.dbBackup.signingKeyDeleteContent"),
    okText: t("certd.common.confirm"),
    cancelText: t("certd.common.cancel"),
    okButtonProps: { danger: true },
    async onOk() {
      const doDelete = async () => {
        try {
          const verifyToken = getSecretAccessToken();
          const res = await api.DeleteDbBackupSigningKey({ keyId: item.keyId, verifyToken });
          applySigningKeysResult(res);
          notification.success({ message: t("certd.sys.settings.dbBackup.signingKeyDeleteSuccess") });
        } catch (e: any) {
          notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.signingKeyImportFailed") });
        }
      };
      await openStepUp(t("certd.sys.settings.dbBackup.signingKeyStepUpTitle"), t("certd.sys.settings.dbBackup.signingKeyStepUpDesc"), doDelete);
    },
  });
}

onBeforeUnmount(() => {
  clearTrustCountdown();
});

onMounted(async () => {
  await loadFiles();
});
</script>

<style lang="less">
.sys-settings-db-backup {
  .db-backup-dir-panel {
    padding: 14px 16px;
    border: 1px solid #e5eaf1;
    border-radius: 10px;
    background: linear-gradient(180deg, #ffffff 0%, #fbfdff 100%);
    box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
  }

  .db-backup-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .db-backup-dir-box {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 1;
    min-width: 320px;
  }

  .db-backup-dir-label {
    white-space: nowrap;
    font-weight: 500;
  }

  .db-backup-dir-input {
    max-width: 360px;
  }

  .db-backup-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .db-backup-resolved-path {
    margin-top: 8px;
    color: rgba(0, 0, 0, 0.65);
  }

  .path-value {
    word-break: break-all;
    font-family: monospace;
  }

  .db-backup-list-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin: 16px 0 10px;
  }

  .db-backup-list-title {
    color: #1f2937;
    font-weight: 600;
  }

  .db-backup-list-tip {
    color: #7b8794;
    font-size: 12px;
  }

  .db-backup-card-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
    gap: 12px;
  }

  .db-backup-file-card {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: 12px;
    padding: 16px;
    border: 1px solid #e5eaf1;
    border-radius: 10px;
    background: linear-gradient(180deg, #ffffff 0%, #fbfdff 100%);
    box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
    cursor: pointer;
    transition:
      border-color 160ms ease-out,
      box-shadow 160ms ease-out,
      transform 160ms ease-out;

    &:hover {
      border-color: #7dc4ff;
      box-shadow: 0 8px 24px rgba(15, 23, 42, 0.08);
      transform: translateY(-1px);
    }

    &:focus-visible {
      outline: 2px solid rgba(0, 183, 255, 0.35);
      outline-offset: 1px;
    }
  }

  .db-backup-card-head {
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }

  .db-backup-card-icon {
    display: flex;
    width: 38px;
    height: 38px;
    flex: none;
    align-items: center;
    justify-content: center;
    border-radius: 10px;
    color: #8c8c8c;
    background: rgba(140, 140, 140, 0.12);
    font-size: 20px;

    &.is-none {
      color: #d48806;
      background: rgba(250, 173, 20, 0.14);
    }

    &.is-password {
      color: #722ed1;
      background: rgba(114, 46, 209, 0.1);
    }

    &.is-key {
      color: #389e0d;
      background: rgba(82, 196, 26, 0.12);
    }

    &.is-unknown {
      color: #8c8c8c;
      background: rgba(140, 140, 140, 0.12);
    }
  }

  .db-backup-card-title {
    display: -webkit-box;
    min-width: 0;
    flex: 1;
    overflow: hidden;
    color: #1f2937;
    font-size: 14px;
    font-weight: 600;
    line-height: 21px;
    word-break: break-all;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
  }

  .db-backup-card-tag {
    flex: none;
    margin: 0;
    border-radius: 6px;
  }

  .db-backup-card-warning {
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 6px 8px;
    border-radius: 6px;
    color: #ad6800;
    background: #fff7e6;
    font-size: 12px;
    line-height: 18px;
  }

  .db-backup-card-meta {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-top: 10px;
    border-top: 1px dashed #e8edf3;
  }

  .db-backup-card-meta-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    font-size: 13px;

    .meta-label {
      color: #7b8794;
    }

    .meta-value {
      min-width: 0;
      color: #1f2937;
      font-weight: 500;
      text-align: right;
      word-break: break-all;
    }
  }

  .db-backup-card-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-top: auto;
    padding-top: 10px;
    border-top: 1px solid #f0f2f5;
  }

  .db-backup-card-actions {
    display: flex;
    flex: none;
    align-items: center;
    gap: 6px;
  }

  .db-backup-confirm-info {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 8px;
    padding: 12px;
    border: 1px solid #e5eaf1;
    border-radius: 8px;
    background: #fbfdff;
  }

  .db-backup-confirm-desc {
    color: rgba(0, 0, 0, 0.65);
    font-size: 13px;
    line-height: 20px;
  }

  .db-backup-confirm-row {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    font-size: 13px;
    line-height: 20px;
  }

  .db-backup-confirm-row .confirm-label {
    flex: none;
    width: 76px;
    color: rgba(0, 0, 0, 0.45);
  }

  .db-backup-confirm-row .confirm-value {
    min-width: 0;
    color: rgba(0, 0, 0, 0.85);
    word-break: break-all;
  }

  .db-backup-card-tip {
    color: #7b8794;
    font-size: 12px;
    line-height: 18px;
  }

  .db-backup-empty {
    padding: 48px 0;
  }

  .file-name {
    word-break: break-all;
    font-family: monospace;
  }

  .db-backup-number-input {
    width: 180px;
  }
}

.db-backup-restore-content {
  .db-backup-restore-loading {
    padding: 24px 0;
    text-align: center;
    color: rgba(0, 0, 0, 0.45);
  }

  .db-backup-untrusted-panel {
    margin-bottom: 16px;
    padding: 12px 14px;
    border: 1px solid #ffe58f;
    border-radius: 10px;
    background: #fffbe6;
  }

  .db-backup-untrusted-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 10px;
    margin-top: 10px;
  }

  .trust-countdown {
    color: #d48806;
    font-size: 12px;
  }

  .db-backup-risk-accept {
    margin: -8px 0 16px;
    padding: 10px 12px;
    border: 1px solid #ffe58f;
    border-radius: 8px;
    background: #fffbe6;
  }

  .db-backup-signing-content {
    .db-backup-signing-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 10px;
    }

    .db-backup-signing-helper {
      margin-top: 8px;
    }

    .db-backup-trusted-key-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
      margin-bottom: 16px;
    }

    .db-backup-trusted-key-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 12px;
      border: 1px solid #e5eaf1;
      border-radius: 8px;
      background: #fbfdff;
    }

    .trusted-key-meta {
      flex: 1;
      min-width: 0;
    }

    .trusted-key-id {
      color: #1f2937;
      font-family: monospace;
      font-size: 13px;
      word-break: break-all;
    }

    .trusted-key-signer {
      margin-top: 2px;
      color: rgba(0, 0, 0, 0.45);
      font-size: 12px;
      word-break: break-all;
    }

    .trusted-key-no-remark {
      color: rgba(0, 0, 0, 0.3);
    }

    .trusted-key-actions {
      display: flex;
      flex: none;
      gap: 8px;
    }

    .trusted-key-remark-edit {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-top: 6px;
    }

    .db-backup-descriptions {
      margin-bottom: 8px;
    }
  }

  .db-backup-preview-header {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 12px;
  }

  .db-backup-section-title {
    margin: 16px 0 8px;
    font-weight: 600;
  }

  .db-backup-descriptions {
    width: 100%;
  }

  .db-backup-upload-option {
    margin-top: 16px;
    padding: 12px 14px;
    border: 1px solid #e8edf3;
    border-radius: 8px;
    background: #fafcff;

    .db-backup-upload-option-title {
      margin-bottom: 8px;
      font-weight: 600;
    }

    .db-backup-upload-option-label {
      margin-left: 8px;
    }
  }

  .db-backup-restore-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 16px;
  }
}

@media (max-width: 720px) {
  .sys-settings-db-backup {
    .db-backup-card-grid {
      grid-template-columns: 1fr;
    }

    .db-backup-dir-box {
      flex-wrap: wrap;
      min-width: 0;
    }

    .db-backup-dir-input {
      max-width: none;
      flex: 1;
      min-width: 180px;
    }
  }
}

.dark .sys-settings-db-backup {
  .db-backup-confirm-info {
    border-color: rgba(148, 163, 184, 0.24);
    background: rgba(31, 41, 55, 0.72);
  }

  .db-backup-confirm-desc,
  .db-backup-confirm-row .confirm-value {
    color: rgba(255, 255, 255, 0.88);
  }

  .db-backup-confirm-row .confirm-label {
    color: rgba(255, 255, 255, 0.45);
  }

  .db-backup-dir-panel,
  .db-backup-file-card {
    border-color: rgba(148, 163, 184, 0.24);
    background: linear-gradient(180deg, rgba(31, 41, 55, 0.96) 0%, rgba(24, 32, 45, 0.96) 100%);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
  }

  .db-backup-file-card:hover {
    border-color: rgba(125, 196, 255, 0.7);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
  }

  .db-backup-resolved-path {
    color: rgba(255, 255, 255, 0.65);
  }

  .db-backup-list-title,
  .db-backup-card-title,
  .db-backup-source-tag {
    margin: 0;
    border-radius: 6px;
  }

  .db-backup-card-meta-row .meta-value {
    color: rgba(255, 255, 255, 0.88);
  }

  .db-backup-list-tip,
  .db-backup-card-tip,
  .db-backup-card-meta-row .meta-label {
    color: rgba(255, 255, 255, 0.45);
  }

  .db-backup-card-warning {
    color: #ffd591;
    background: rgba(250, 173, 20, 0.16);
  }

  .db-backup-card-meta {
    border-top-color: rgba(255, 255, 255, 0.12);
  }

  .db-backup-card-footer {
    border-top-color: rgba(255, 255, 255, 0.1);
  }
}

.dark .db-backup-restore-content {
  .db-backup-restore-loading {
    color: rgba(255, 255, 255, 0.45);
  }

  .db-backup-upload-option {
    border-color: rgba(148, 163, 184, 0.24);
    background: rgba(31, 41, 55, 0.72);
  }

  .db-backup-risk-accept,
  .db-backup-untrusted-panel {
    border-color: rgba(250, 173, 20, 0.35);
    background: rgba(250, 173, 20, 0.12);
  }

  .trust-countdown {
    color: #ffd591;
  }
}

.dark .db-backup-signing-content {
  .db-backup-trusted-key-item {
    border-color: rgba(148, 163, 184, 0.24);
    background: rgba(31, 41, 55, 0.72);
  }

  .trusted-key-id {
    color: rgba(255, 255, 255, 0.88);
  }

  .trusted-key-signer {
    color: rgba(255, 255, 255, 0.45);
  }

  .trusted-key-no-remark {
    color: rgba(255, 255, 255, 0.28);
  }
}
</style>
