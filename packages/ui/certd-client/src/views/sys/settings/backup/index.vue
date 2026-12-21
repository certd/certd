<template>
  <div class="sys-settings-form sys-settings-db-backup db-backup-page">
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
          <a-button @click="openScheduleDialog">{{ t("certd.sys.settings.dbBackup.scheduleButton") }}</a-button>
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
      <span class="db-backup-list-tip">{{ t("certd.sys.settings.dbBackup.listTip") }}</span>
    </div>
    <div class="db-backup-crud-wrap">
      <fs-crud ref="crudRef" v-bind="crudBinding" />
    </div>

    <a-modal
      v-model:open="backupModalOpen"
      :title="t('certd.sys.settings.dbBackup.manualBackupTitle')"
      :confirm-loading="backupRunning"
      :ok-text="t('certd.sys.settings.dbBackup.startBackup')"
      :cancel-text="t('certd.common.cancel')"
      width="660px"
      @ok="submitBackup"
      @cancel="backupModalOpen = false"
    >
      <div class="sys-settings-db-backup">
        <a-spin :spinning="backupInfoLoading">
          <a-descriptions class="db-backup-descriptions" bordered :column="backupInfo?.dbType === 'postgres' ? 2 : 1" size="small">
            <a-descriptions-item :label="t('certd.sys.settings.dbBackup.currentDatabase')">{{ formatDbType(backupInfo?.dbType) }}</a-descriptions-item>
            <a-descriptions-item v-if="backupInfo?.dbType === 'postgres'" :label="t('certd.sys.settings.dbBackup.pgDumpStatus')">
              {{ backupInfo?.pgDumpAvailable ? t("certd.sys.settings.dbBackup.pgDumpDetected") : t("certd.sys.settings.dbBackup.pgDumpNotFound") }}
            </a-descriptions-item>
          </a-descriptions>
          <a-form layout="vertical" class="mt-4">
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
            <a-form-item v-if="backupInfo?.pgDumpPathRequired" :label="t('certd.sys.settings.dbBackup.pgDumpPath')">
              <a-input v-model:value="backupForm.pgDumpPath" :placeholder="t('certd.sys.settings.dbBackup.pgDumpPathPlaceholder')" />
              <div class="helper">{{ t("certd.sys.settings.dbBackup.pgDumpNotFound") }}</div>
            </a-form-item>
          </a-form>
        </a-spin>
      </div>
    </a-modal>

    <a-modal
      v-model:open="scheduleModalOpen"
      :title="t('certd.sys.settings.dbBackup.scheduleTitle')"
      :confirm-loading="scheduleSaving"
      :ok-text="t('certd.common.save')"
      :cancel-text="t('certd.common.cancel')"
      width="720px"
      @ok="submitSchedule"
      @cancel="scheduleModalOpen = false"
    >
      <div class="sys-settings-db-backup">
        <a-spin :spinning="scheduleLoading">
          <a-form layout="vertical">
            <a-form-item :label="t('certd.sys.settings.dbBackup.scheduleCron')">
              <CronEditor v-model="scheduleForm.cron" />
              <div class="helper">{{ t("certd.sys.settings.dbBackup.scheduleCronHelper") }}</div>
            </a-form-item>
            <a-form-item :label="t('certd.sys.settings.dbBackup.filePrefix')">
              <a-input v-model:value="scheduleForm.filePrefix" />
            </a-form-item>
            <a-form-item :label="t('certd.sys.settings.dbBackup.withUpload')">
              <a-switch v-model:checked="scheduleForm.withUpload" />
              <span class="helper ml-2">{{ t("certd.sys.settings.dbBackup.withUploadHelper") }}</span>
            </a-form-item>
            <a-form-item v-if="backupInfo?.pgDumpPathRequired" :label="t('certd.sys.settings.dbBackup.pgDumpPath')">
              <a-input v-model:value="scheduleForm.pgDumpPath" :placeholder="t('certd.sys.settings.dbBackup.pgDumpPathPlaceholder')" />
              <div class="helper">{{ t("certd.sys.settings.dbBackup.pgDumpNotFound") }}</div>
            </a-form-item>
            <a-form-item :label="t('certd.sys.settings.dbBackup.scheduleRetainDays')">
              <a-input-number v-model:value="scheduleForm.retainDays" :min="0" :precision="0" />
              <div class="helper">{{ t("certd.sys.settings.dbBackup.scheduleRetainDaysHelper") }}</div>
            </a-form-item>
            <a-form-item :label="t('certd.sys.settings.dbBackup.scheduleMaxBackupCount')">
              <a-input-number v-model:value="scheduleForm.maxBackupCount" :min="0" :precision="0" />
              <div class="helper">{{ t("certd.sys.settings.dbBackup.scheduleMaxBackupCountHelper") }}</div>
            </a-form-item>
          </a-form>
        </a-spin>
      </div>
    </a-modal>

    <a-modal v-model:open="signingKeyModalOpen" :title="t('certd.sys.settings.dbBackup.signingKeysTitle')" width="880px" :footer="null">
      <div class="sys-settings-db-backup">
        <a-spin :spinning="signingKeysLoading">
          <div class="db-backup-panel">
            <div class="db-backup-panel-head">
              <div class="db-backup-panel-title">{{ t("certd.sys.settings.dbBackup.localSigningKey") }}</div>
              <div class="db-backup-panel-desc">{{ t("certd.sys.settings.dbBackup.localSigningKeyHelper") }}</div>
            </div>
            <template v-if="signingKeys.local">
              <a-descriptions class="db-backup-descriptions" bordered :column="1" size="small">
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.keyId')">
                  <span class="path-value">{{ signingKeys.local.keyId }}</span>
                </a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.signer')">{{ signingKeys.local.signer }}</a-descriptions-item>
              </a-descriptions>
              <a-textarea class="db-backup-pem-input mt-3" :value="signingKeys.local.publicKeyPem" :rows="5" readonly spellcheck="false" />
              <div class="db-backup-signing-actions">
                <a-button size="small" @click="copyPublicKey(signingKeys.local.publicKeyPem)">{{ t("certd.sys.settings.dbBackup.copyPublicKey") }}</a-button>
              </div>
            </template>
            <a-alert v-else type="info" show-icon :message="t('certd.sys.settings.dbBackup.localSigningKeyNotGenerated')" />
          </div>

          <div class="db-backup-panel">
            <div class="db-backup-panel-head">
              <div class="db-backup-panel-title">{{ t("certd.sys.settings.dbBackup.trustedSigningKeys") }} ({{ signingKeys.imported.length }})</div>
            </div>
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
                      <a-button size="small" @click="editingTrustedKeyId = ''">{{ t("certd.sys.settings.dbBackup.cancelRemark") }}</a-button>
                    </div>
                  </template>
                  <template v-else>
                    <div class="trusted-key-signer">
                      <span>{{ item.signer }}</span>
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
          </div>

          <div class="db-backup-panel">
            <div class="db-backup-panel-head">
              <div class="db-backup-panel-title">{{ t("certd.sys.settings.dbBackup.importSigningKeyTitle") }}</div>
              <div class="db-backup-panel-desc">{{ t("certd.sys.settings.dbBackup.importSigningKeyHelper") }}</div>
            </div>
            <a-textarea v-model:value="importPublicKey" class="db-backup-pem-input" :rows="5" spellcheck="false" :placeholder="t('certd.sys.settings.dbBackup.importSigningKeyPlaceholder')" />
            <a-input v-model:value="importPublicKeyRemark" class="mt-3" :maxlength="200" show-count :placeholder="t('certd.sys.settings.dbBackup.importSigningKeyRemarkPlaceholder')" />
            <div class="db-backup-signing-actions">
              <a-button type="primary" :loading="signingKeyImporting" @click="onImportTrustedKey">{{ t("certd.sys.settings.dbBackup.importSigningKey") }}</a-button>
            </div>
          </div>
        </a-spin>
      </div>
    </a-modal>

    <a-modal v-model:open="previewModalOpen" :title="t('certd.sys.settings.dbBackup.previewTitle', { name: previewFile?.name || '' })" width="820px" :footer="null">
      <div class="sys-settings-db-backup">
        <a-spin :spinning="previewLoading">
          <template v-if="previewResult">
            <a-alert v-if="previewSignatureAlert" class="mb-4" type="warning" show-icon :message="previewSignatureAlert" :description="previewResult.signature?.reason" />
            <div class="db-backup-preview-header">
              <a-tag :color="getSignatureSourceColor(previewResult.signatureSource)">{{ getSignatureSourceLabel(t, previewResult.signatureSource) }}</a-tag>
              <span class="file-name">{{ previewFile?.name }}</span>
            </div>
            <a-descriptions class="db-backup-descriptions" bordered :column="2" size="small">
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.databaseType')">{{ formatDbType(manifest?.database_type) }}</a-descriptions-item>
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.createdAt')">{{ formatTime(manifest?.created_at) }}</a-descriptions-item>
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.certdVersion')">{{ manifest?.certd_version || "-" }}</a-descriptions-item>
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.backupSource')">
                <a-tag :color="getBackupSourceColor(manifest?.backup_source)">{{ getBackupSourceLabel(t, manifest?.backup_source) }}</a-tag>
              </a-descriptions-item>
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.databaseFile')" :span="2">{{ previewResult.databaseFile || "-" }}</a-descriptions-item>
            </a-descriptions>

            <template v-if="summary">
              <div class="db-backup-section-title">{{ t("certd.sys.settings.dbBackup.summaryTitle") }}</div>
              <a-descriptions class="db-backup-descriptions" bordered :column="2" size="small">
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.systemMode')">{{ summary.admin_mode === "enterprise" ? "企业项目管理" : "SaaS" }}</a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.databaseVersion')">{{ summary.database_version || "-" }}</a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.userCount')">{{ summary.user_count ?? "-" }} / {{ summary.user_enabled_count ?? "-" }}</a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.projectCount')">{{ summary.project_count ?? "-" }} / {{ summary.project_enabled_count ?? "-" }}</a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.pipelineCount')">{{ summary.pipeline_count ?? "-" }} / {{ summary.pipeline_enabled_count ?? "-" }}</a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.certCount')">{{ summary.cert_count ?? "-" }}</a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.lastPipelineSuccessTime')" :span="2">{{ formatTime(summary.last_pipeline_success_time) }}</a-descriptions-item>
              </a-descriptions>
            </template>

            <template v-if="previewResult.signature?.publicKeyPem">
              <div class="db-backup-section-title">{{ t("certd.sys.settings.dbBackup.signaturePublicKey") }}</div>
              <a-textarea class="db-backup-pem-input" :value="previewResult.signature.publicKeyPem" :rows="5" readonly spellcheck="false" />
            </template>

            <div class="db-backup-section-title">{{ t("certd.sys.settings.dbBackup.archiveFiles") }}</div>
            <a-table class="db-backup-preview-files" :columns="previewFileColumns" :data-source="previewFiles" :pagination="false" row-key="name" size="small">
              <template #bodyCell="{ column, record }">
                <template v-if="column.key === 'name'">
                  <span class="path-value">{{ record.name }}</span>
                </template>
                <template v-else-if="column.key === 'size'">
                  {{ formatSize(record.size) }}
                </template>
              </template>
            </a-table>
          </template>
        </a-spin>
      </div>
    </a-modal>

    <a-modal v-model:open="restoreModalOpen" :title="t('certd.sys.settings.dbBackup.restoreTitle', { name: restoreFile?.name || '' })" width="860px" :footer="null" :mask-closable="false" @cancel="closeRestoreModal">
      <div class="sys-settings-db-backup">
        <a-spin :spinning="restoreLoading">
          <template v-if="restorePreview">
            <a-alert v-if="restoreInstanceAlert" class="mb-4" :type="restoreInstanceAlert.type" show-icon :message="restoreInstanceAlert.message" :description="restoreInstanceAlert.description" />
            <a-alert v-if="restoreSignatureAlert" class="mb-4" type="error" show-icon :message="restoreSignatureAlert.message" :description="restoreSignatureAlert.description" />
            <a-alert
              v-if="restorePreview.filenameModified"
              class="mb-4"
              type="warning"
              show-icon
              :message="t('certd.sys.settings.dbBackup.filenameModifiedTitle')"
              :description="t('certd.sys.settings.dbBackup.filenameModifiedDesc')"
            />
            <div class="db-backup-preview-header">
              <a-tag :color="getBackupSourceColor(restoreManifest?.backup_source)">{{ getBackupSourceLabel(t, restoreManifest?.backup_source) }}</a-tag>
              <a-tag :color="getSignatureSourceColor(restorePreview.signatureSource)">{{ getSignatureSourceLabel(t, restorePreview.signatureSource) }}</a-tag>
              <span class="file-name">{{ restoreFile?.name }}</span>
            </div>
            <a-descriptions class="db-backup-descriptions" bordered :column="2" size="small">
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.databaseType')">{{ formatDbType(restoreManifest?.database_type) }}</a-descriptions-item>
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.createdAt')">{{ formatTime(restoreManifest?.created_at) }}</a-descriptions-item>
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.certdVersion')">{{ restoreManifest?.certd_version || "-" }}</a-descriptions-item>
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.backupSource')">
                <a-tag :color="getBackupSourceColor(restoreManifest?.backup_source)">{{ getBackupSourceLabel(t, restoreManifest?.backup_source) }}</a-tag>
              </a-descriptions-item>
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.databaseFile')" :span="2">{{ restorePreview.databaseFile || "-" }}</a-descriptions-item>
            </a-descriptions>

            <template v-if="restoreSummary">
              <div class="db-backup-section-title">{{ t("certd.sys.settings.dbBackup.summaryTitle") }}</div>
              <a-descriptions class="db-backup-descriptions" bordered :column="2" size="small">
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.systemMode')">{{ restoreSummary.admin_mode === "enterprise" ? "企业项目管理" : "SaaS" }}</a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.databaseVersion')">{{ restoreSummary.database_version || "-" }}</a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.userCount')">{{ restoreSummary.user_count ?? "-" }} / {{ restoreSummary.user_enabled_count ?? "-" }}</a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.projectCount')">{{ restoreSummary.project_count ?? "-" }} / {{ restoreSummary.project_enabled_count ?? "-" }}</a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.pipelineCount')">{{ restoreSummary.pipeline_count ?? "-" }} / {{ restoreSummary.pipeline_enabled_count ?? "-" }}</a-descriptions-item>
                <a-descriptions-item :label="t('certd.sys.settings.dbBackup.certCount')">{{ restoreSummary.cert_count ?? "-" }}</a-descriptions-item>
              </a-descriptions>
            </template>

            <template v-if="restorePreview.signature?.publicKeyPem && restorePreview.signature?.status !== 'valid'">
              <div class="db-backup-section-title">{{ t("certd.sys.settings.dbBackup.signaturePublicKey") }}</div>
              <a-textarea class="db-backup-pem-input" :value="restorePreview.signature.publicKeyPem" :rows="4" readonly spellcheck="false" />
              <div v-if="restorePreview.signature?.status === 'untrusted'" class="helper mt-2">{{ t("certd.sys.settings.dbBackup.untrustedKeyImportHelper") }}</div>
            </template>

            <div class="db-backup-section-title">{{ t("certd.sys.settings.dbBackup.archiveFiles") }}</div>
            <a-table class="db-backup-preview-files" :columns="previewFileColumns" :data-source="restoreFiles" :pagination="false" row-key="name" size="small">
              <template #bodyCell="{ column, record }">
                <template v-if="column.key === 'name'">
                  <span class="path-value">{{ record.name }}</span>
                </template>
                <template v-else-if="column.key === 'size'">
                  {{ formatSize(record.size) }}
                </template>
              </template>
            </a-table>

            <div class="db-backup-upload-option">
              <div class="db-backup-upload-option-title">{{ t("certd.sys.settings.dbBackup.uploadRestoreTitle") }}</div>
              <a-switch v-model:checked="overwriteUploads" />
              <span class="db-backup-upload-option-label">{{ t("certd.sys.settings.dbBackup.overwriteUploads") }}</span>
              <div class="helper">{{ t("certd.sys.settings.dbBackup.uploadRestoreHelper") }}</div>
            </div>
            <div v-if="restoreInstanceCheck?.requiresConfirmation" class="db-backup-instance-risk-confirm">
              <a-checkbox v-model:checked="acceptInstanceMismatchRisk">{{ t("certd.sys.settings.dbBackup.acceptInstanceMismatchRisk") }}</a-checkbox>
            </div>
            <a-alert class="mt-4" type="warning" show-icon :message="t('certd.sys.settings.dbBackup.preRestoreBackupTip')" />
            <div class="db-backup-restore-actions">
              <a-button @click="closeRestoreModal">{{ t("certd.common.cancel") }}</a-button>
              <a-button type="primary" danger :loading="restoreRunning" :disabled="restoreDisabled" @click="confirmRestore">
                {{ t("certd.sys.settings.dbBackup.confirmRestore") }}
              </a-button>
            </div>
          </template>
          <template v-else>
            <a-empty :description="t('certd.sys.settings.dbBackup.previewEmpty')" />
            <div class="db-backup-restore-actions">
              <a-button @click="closeRestoreModal">{{ t("certd.common.cancel") }}</a-button>
              <a-button type="primary" :loading="restoreLoading" @click="runRestorePreview">{{ t("certd.sys.settings.dbBackup.retryPreview") }}</a-button>
            </div>
          </template>
        </a-spin>
      </div>
    </a-modal>
  </div>
</template>

<script setup lang="tsx">
import { computed, onMounted, reactive, ref } from "vue";
import { Alert, Descriptions, Modal, notification } from "ant-design-vue";
import { useFs } from "@fast-crud/fast-crud";
import { useI18n } from "/src/locales";
import CronEditor from "/@/components/cron-editor/index.vue";
import { useStepUp } from "/@/use/use-step-up";
import { getSecretAccessToken } from "/@/views/certd/access/api";
import * as api from "./api";
import createCrudOptions from "./crud";
import { formatSize, formatTime, getBackupSourceColor, getBackupSourceLabel, getSignatureSourceColor, getSignatureSourceLabel } from "./display";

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

const crudContext = {
  getFiles: () => files.value,
  openPreview: (file: api.DbBackupFileItem) => openPreviewDialog(file),
  openRestore: (file: api.DbBackupFileItem) => openRestoreDialog(file),
  deleteFile: (file: api.DbBackupFileItem) => onDeleteBackupFile(file),
};
const { crudBinding, crudRef, crudExpose } = useFs({ createCrudOptions, context: crudContext });

async function loadFiles() {
  loading.value = true;
  try {
    const res = await api.ListDbBackupFiles(activeDir.value);
    resolvedDir.value = res?.resolvedDir || res?.dir || "";
    files.value = res?.files || [];
    localStorage.setItem(DIR_STORAGE_KEY, activeDir.value);
    crudExpose.doRefresh();
  } catch (e: any) {
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.listFailed") });
  } finally {
    loading.value = false;
  }
}

function onApplyDir() {
  const nextDir = String(backupDir.value || "").trim() || "certd_backup";
  openStepUp(t("certd.sys.settings.dbBackup.dirStepUpTitle"), t("certd.sys.settings.dbBackup.dirStepUpDesc"), async () => {
    try {
      const verifyToken = getSecretAccessToken();
      const res = await api.SaveDbBackupDir({ dir: nextDir, verifyToken });
      backupDir.value = res.dir;
      activeDir.value = res.dir;
      localStorage.setItem(DIR_STORAGE_KEY, res.dir);
      await loadFiles();
      notification.success({ message: t("certd.sys.settings.dbBackup.dirSaveSuccess") });
    } catch (e: any) {
      notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.dirSaveFailed") });
    }
  });
}

async function initBackupDir() {
  try {
    const res = await api.GetDbBackupDir();
    if (res?.dir) {
      backupDir.value = res.dir;
      activeDir.value = res.dir;
    }
  } catch (e: any) {
    // 读取失败时沿用缓存目录，服务端仍会校验配置目录
  }
}

function formatDbType(dbType?: string) {
  if (dbType === "sqlite") {
    return "SQLite";
  }
  if (dbType === "mysql") {
    return "MySQL";
  }
  if (dbType === "mariadb") {
    return "MariaDB";
  }
  if (dbType === "postgres") {
    return "PostgreSQL";
  }
  return dbType || "-";
}

const backupInfoLoading = ref(false);
const backupInfo = ref<api.DbBackupInfo | null>(null);
const backupModalOpen = ref(false);
const backupRunning = ref(false);
const backupForm = reactive({
  filePrefix: "Certd_db_backup",
  withUpload: true,
  pgDumpPath: "",
});

async function loadBackupInfo() {
  backupInfoLoading.value = true;
  try {
    backupInfo.value = await api.GetDbBackupInfo();
  } catch (e: any) {
    backupInfo.value = null;
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.backupInfoLoadFailed") });
  } finally {
    backupInfoLoading.value = false;
  }
}

async function openBackupDialog() {
  backupModalOpen.value = true;
  await loadBackupInfo();
}

async function submitBackup() {
  if (backupInfo.value?.pgDumpPathRequired && !backupForm.pgDumpPath.trim()) {
    notification.warning({ message: t("certd.sys.settings.dbBackup.pgDumpNotFound") });
    return;
  }
  backupRunning.value = true;
  try {
    const options: api.DbBackupRunOptions = {
      dir: activeDir.value,
      filePrefix: backupForm.filePrefix,
      withUpload: backupForm.withUpload,
    };
    if (backupInfo.value?.pgDumpPathRequired) {
      options.pgDumpPath = backupForm.pgDumpPath.trim() || undefined;
    }
    const res = await api.RunDbBackup(options);
    notification.success({
      message: t("certd.sys.settings.dbBackup.backupSuccess", { filename: res.filename }),
      duration: 6,
    });
    backupModalOpen.value = false;
    await loadFiles();
  } catch (e: any) {
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.backupFailed") });
  } finally {
    backupRunning.value = false;
  }
}

const scheduleModalOpen = ref(false);
const scheduleLoading = ref(false);
const scheduleSaving = ref(false);
const scheduleForm = reactive({
  cron: "",
  filePrefix: "Certd_db_backup",
  withUpload: true,
  pgDumpPath: "",
  retainDays: 0,
  maxBackupCount: 0,
});

async function openScheduleDialog() {
  scheduleModalOpen.value = true;
  scheduleLoading.value = true;
  try {
    await loadBackupInfo();
    const res = await api.GetDbBackupSchedule();
    scheduleForm.cron = res.cron || "";
    scheduleForm.filePrefix = res.filePrefix || "Certd_db_backup";
    scheduleForm.withUpload = res.withUpload !== false;
    scheduleForm.pgDumpPath = res.pgDumpPath || "";
    scheduleForm.retainDays = Number(res.retainDays || 0);
    scheduleForm.maxBackupCount = Number(res.maxBackupCount || 0);
  } catch (e: any) {
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.scheduleLoadFailed") });
  } finally {
    scheduleLoading.value = false;
  }
}

async function submitSchedule() {
  if (backupInfo.value?.pgDumpPathRequired && !scheduleForm.pgDumpPath.trim()) {
    notification.warning({ message: t("certd.sys.settings.dbBackup.pgDumpNotFound") });
    return;
  }
  scheduleSaving.value = true;
  try {
    await openStepUp(t("certd.sys.settings.dbBackup.scheduleStepUpTitle"), t("certd.sys.settings.dbBackup.scheduleStepUpDesc"), async () => {
      try {
        const verifyToken = getSecretAccessToken();
        await api.SaveDbBackupSchedule({
          cron: scheduleForm.cron || "",
          filePrefix: scheduleForm.filePrefix,
          withUpload: scheduleForm.withUpload,
          pgDumpPath: scheduleForm.pgDumpPath.trim(),
          retainDays: Number(scheduleForm.retainDays || 0),
          maxBackupCount: Number(scheduleForm.maxBackupCount || 0),
          verifyToken,
        });
        scheduleModalOpen.value = false;
        notification.success({ message: t("certd.sys.settings.dbBackup.scheduleSaveSuccess") });
      } catch (e: any) {
        notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.scheduleSaveFailed") });
      }
    });
  } finally {
    scheduleSaving.value = false;
  }
}

const signingKeyModalOpen = ref(false);
const signingKeysLoading = ref(false);
const signingKeyImporting = ref(false);
const importPublicKey = ref("");
const importPublicKeyRemark = ref("");
const editingTrustedKeyId = ref("");
const editingTrustedKeyRemark = ref("");
const signingKeys = reactive<api.DbBackupSigningKeysResult>({ local: null, imported: [] });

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
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.signingKeyLoadFailed") });
  } finally {
    signingKeysLoading.value = false;
  }
}

async function openSigningKeyDialog() {
  signingKeyModalOpen.value = true;
  await loadSigningKeys();
}

async function copyPublicKey(publicKeyPem: string) {
  try {
    await navigator.clipboard.writeText(publicKeyPem);
    notification.success({ message: t("certd.sys.settings.dbBackup.copyPublicKeySuccess") });
  } catch (e) {
    notification.error({ message: t("certd.sys.settings.dbBackup.copyPublicKeyFailed") });
  }
}

async function onImportTrustedKey() {
  const publicKey = importPublicKey.value.trim();
  if (!publicKey) {
    notification.warning({ message: t("certd.sys.settings.dbBackup.importSigningKeyPlaceholder") });
    return;
  }
  const remark = importPublicKeyRemark.value.trim();
  await openStepUp(t("certd.sys.settings.dbBackup.signingKeyStepUpTitle"), t("certd.sys.settings.dbBackup.signingKeyStepUpDesc"), async () => {
    try {
      const verifyToken = getSecretAccessToken();
      const res = await api.ImportDbBackupSigningKey({ publicKey, remark, verifyToken });
      applySigningKeysResult(res);
      importPublicKey.value = "";
      importPublicKeyRemark.value = "";
      notification.success({ message: t("certd.sys.settings.dbBackup.importSigningKeySuccess") });
    } catch (e: any) {
      notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.importSigningKeyFailed") });
    }
  });
}

function startEditTrustedKeyRemark(item: api.DbBackupSigningKeyInfo) {
  editingTrustedKeyId.value = item.keyId;
  editingTrustedKeyRemark.value = item.remark || "";
}

async function onSaveTrustedKeyRemark(item: api.DbBackupSigningKeyInfo) {
  const remark = editingTrustedKeyRemark.value.trim();
  await openStepUp(t("certd.sys.settings.dbBackup.signingKeyStepUpTitle"), t("certd.sys.settings.dbBackup.signingKeyStepUpDesc"), async () => {
    try {
      const verifyToken = getSecretAccessToken();
      const res = await api.UpdateDbBackupSigningKeyRemark({ keyId: item.keyId, remark, verifyToken });
      applySigningKeysResult(res);
      editingTrustedKeyId.value = "";
      notification.success({ message: t("certd.sys.settings.dbBackup.updateSigningKeySuccess") });
    } catch (e: any) {
      notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.updateSigningKeyFailed") });
    }
  });
}

function onDeleteTrustedKey(item: api.DbBackupSigningKeyInfo) {
  Modal.confirm({
    title: t("certd.sys.settings.dbBackup.signingKeyDeleteTitle"),
    width: 520,
    content: () => (
      <div class="sys-settings-db-backup">
        <Alert type="warning" showIcon message={t("certd.sys.settings.dbBackup.signingKeyDeleteContent")} class="mb-4" />
        <Descriptions bordered column={1} size="small">
          <Descriptions.Item label={t("certd.sys.settings.dbBackup.keyId")}>
            <span class="path-value">{item.keyId}</span>
          </Descriptions.Item>
          <Descriptions.Item label={t("certd.sys.settings.dbBackup.signer")}>{item.signer}</Descriptions.Item>
          <Descriptions.Item label={t("certd.sys.settings.dbBackup.remark")}>{item.remark || "-"}</Descriptions.Item>
        </Descriptions>
      </div>
    ),
    okText: t("common.delete"),
    cancelText: t("certd.common.cancel"),
    okButtonProps: { danger: true },
    onOk: async () => {
      await openStepUp(t("certd.sys.settings.dbBackup.signingKeyStepUpTitle"), t("certd.sys.settings.dbBackup.signingKeyStepUpDesc"), async () => {
        try {
          const verifyToken = getSecretAccessToken();
          const res = await api.DeleteDbBackupSigningKey({ keyId: item.keyId, verifyToken });
          applySigningKeysResult(res);
          notification.success({ message: t("certd.sys.settings.dbBackup.deleteSigningKeySuccess") });
        } catch (e: any) {
          notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.deleteSigningKeyFailed") });
        }
      });
    },
  });
}

const previewModalOpen = ref(false);
const previewLoading = ref(false);
const previewFile = ref<api.DbBackupFileItem | null>(null);
const previewResult = ref<api.DbBackupPreviewResult | null>(null);
const manifest = computed(() => previewResult.value?.manifest || null);
const summary = computed(() => manifest.value?.database_summary || null);
const previewFiles = computed(() => manifest.value?.files || []);
const previewFileColumns = [
  { title: t("certd.sys.settings.dbBackup.fileName"), dataIndex: "name", key: "name" },
  { title: t("certd.sys.settings.dbBackup.fileSize"), dataIndex: "size", key: "size" },
];
const previewSignatureAlert = computed(() => {
  const status = previewResult.value?.signature?.status;
  if (status === "invalid") {
    return t("certd.sys.settings.dbBackup.signatureInvalidTitle");
  }
  if (status === "unsigned") {
    return t("certd.sys.settings.dbBackup.signatureUnsignedTitle");
  }
  if (status === "untrusted") {
    return t("certd.sys.settings.dbBackup.untrustedKeyTitle");
  }
  return null;
});

async function openPreviewDialog(file: api.DbBackupFileItem) {
  previewModalOpen.value = true;
  previewLoading.value = true;
  previewFile.value = file;
  previewResult.value = null;
  try {
    previewResult.value = await api.PreviewDbBackup({ dir: activeDir.value, filename: file.name });
  } catch (e: any) {
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.previewFailed") });
  } finally {
    previewLoading.value = false;
  }
}

function onDeleteBackupFile(file: api.DbBackupFileItem) {
  Modal.confirm({
    title: t("certd.sys.settings.dbBackup.deleteConfirmTitle"),
    width: 540,
    content: () => (
      <div class="sys-settings-db-backup">
        <Alert type="warning" showIcon message={t("certd.sys.settings.dbBackup.deleteConfirmDesc")} class="mb-4" />
        <Descriptions class="db-backup-descriptions" bordered column={1} size="small">
          <Descriptions.Item label={t("certd.sys.settings.dbBackup.fileName")}>
            <span class="path-value">{file.name}</span>
          </Descriptions.Item>
          <Descriptions.Item label={t("certd.sys.settings.dbBackup.fileSize")}>{formatSize(file.size)}</Descriptions.Item>
          <Descriptions.Item label={t("certd.sys.settings.dbBackup.fileMtime")}>{formatTime(file.mtime)}</Descriptions.Item>
          <Descriptions.Item label={t("certd.sys.settings.dbBackup.backupSource")}>{getBackupSourceLabel(t, file.backupSource)}</Descriptions.Item>
          <Descriptions.Item label={t("certd.sys.settings.dbBackup.signatureSource")}>{getSignatureSourceLabel(t, file.source)}</Descriptions.Item>
        </Descriptions>
      </div>
    ),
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

const restoreModalOpen = ref(false);
const restoreLoading = ref(false);
const restoreRunning = ref(false);
const restoreFile = ref<api.DbBackupFileItem | null>(null);
const restorePreview = ref<api.DbBackupPreviewResult | null>(null);
const overwriteUploads = ref(false);
const acceptInstanceMismatchRisk = ref(false);
const restoreManifest = computed(() => restorePreview.value?.manifest || null);
const restoreSummary = computed(() => restoreManifest.value?.database_summary || null);
const restoreFiles = computed(() => restoreManifest.value?.files || []);
const restoreInstanceCheck = computed(() => restorePreview.value?.instanceCheck || null);
const restoreInstanceAlert = computed(() => {
  const status = restoreInstanceCheck.value?.status;
  if (status === "different") {
    return {
      type: "error" as const,
      message: t("certd.sys.settings.dbBackup.instanceCheckDifferentTitle"),
      description: t("certd.sys.settings.dbBackup.instanceCheckDifferentDesc"),
    };
  }
  if (status === "key_changed") {
    return {
      type: "warning" as const,
      message: t("certd.sys.settings.dbBackup.instanceCheckKeyChangedTitle"),
      description: t("certd.sys.settings.dbBackup.instanceCheckKeyChangedDesc"),
    };
  }
  if (status === "unknown") {
    return {
      type: "warning" as const,
      message: t("certd.sys.settings.dbBackup.instanceCheckUnknownTitle"),
      description: t("certd.sys.settings.dbBackup.instanceCheckUnknownDesc"),
    };
  }
  return null;
});
const restoreSignatureAlert = computed(() => {
  const status = restorePreview.value?.signature?.status;
  if (status === "invalid") {
    return {
      message: t("certd.sys.settings.dbBackup.signatureInvalidTitle"),
      description: t("certd.sys.settings.dbBackup.signatureInvalidBlockedDesc"),
    };
  }
  if (status === "unsigned") {
    return {
      message: t("certd.sys.settings.dbBackup.signatureUnsignedTitle"),
      description: t("certd.sys.settings.dbBackup.signatureUnsignedBlockedDesc"),
    };
  }
  if (status === "untrusted") {
    return {
      message: t("certd.sys.settings.dbBackup.untrustedKeyTitle"),
      description: t("certd.sys.settings.dbBackup.untrustedKeyDesc"),
    };
  }
  return null;
});
const restoreDisabled = computed(() => {
  if (restorePreview.value?.signature?.status !== "valid") {
    return true;
  }
  if (restoreInstanceCheck.value?.requiresConfirmation === true && !acceptInstanceMismatchRisk.value) {
    return true;
  }
  return false;
});

function resetRestoreState() {
  restorePreview.value = null;
  overwriteUploads.value = false;
  acceptInstanceMismatchRisk.value = false;
}

function closeRestoreModal() {
  restoreModalOpen.value = false;
  restoreRunning.value = false;
  restoreLoading.value = false;
  restoreFile.value = null;
  resetRestoreState();
}

async function runRestorePreview() {
  if (!restoreFile.value) {
    return;
  }
  restoreLoading.value = true;
  try {
    const res = await api.PreviewDbBackup({ dir: activeDir.value, filename: restoreFile.value.name });
    restorePreview.value = res;
    if (res?.signatureSource && restoreFile.value) {
      restoreFile.value.source = res.signatureSource;
    }
  } catch (e: any) {
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.previewFailed") });
  } finally {
    restoreLoading.value = false;
  }
}

async function openRestoreDialog(file: api.DbBackupFileItem) {
  restoreFile.value = file;
  resetRestoreState();
  restoreModalOpen.value = true;
  await runRestorePreview();
}

async function confirmRestore() {
  if (!restoreFile.value || !restorePreview.value || restoreDisabled.value) {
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
        overwriteUploads: overwriteUploads.value,
        acceptInstanceMismatchRisk: acceptInstanceMismatchRisk.value,
        verifyToken,
      });
      closeRestoreModal();
      Modal.success({
        title: t("certd.sys.settings.dbBackup.restoreSuccessTitle"),
        width: 640,
        okText: t("certd.sys.settings.dbBackup.restoreRestartConfirm"),
        content: () => (
          <div class="sys-settings-db-backup">
            <Alert class="mb-4" type="warning" show-icon message={res?.message || t("certd.sys.settings.dbBackup.restoreSuccess")} description={t("certd.sys.settings.dbBackup.restoreRestartTip")} />
          </div>
        ),
      });
      await loadFiles();
    } catch (e: any) {
      notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.restoreFailed") });
    } finally {
      restoreRunning.value = false;
    }
  };
  const stepUpDesc = restoreInstanceCheck.value?.requiresConfirmation ? t("certd.sys.settings.dbBackup.restoreStepUpMismatchDesc") : t("certd.sys.settings.dbBackup.restoreStepUpDesc");
  await openStepUp(t("certd.sys.settings.dbBackup.restoreStepUpTitle"), stepUpDesc, doRestore);
}

onMounted(async () => {
  await initBackupDir();
  await loadFiles();
});
</script>

<style lang="less">
.page-sys-settings .sys-settings-form.sys-settings-db-backup {
  width: 100%;
  max-width: 1200px;
  box-sizing: border-box;
}

.sys-settings-db-backup {
  .db-backup-dir-panel {
    padding: 14px 16px;
    border: 1px solid #e5eaf1;
    border-radius: 10px;
    background: linear-gradient(180deg, #ffffff 0%, #fbfdff 100%);
  }

  .db-backup-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
  }

  .db-backup-dir-box {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 1 1 420px;
  }

  .db-backup-dir-input {
    max-width: 320px;
  }

  .db-backup-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .db-backup-resolved-path,
  .db-backup-list-head {
    margin-top: 8px;
    color: #64748b;
    font-size: 12px;
  }

  .db-backup-list-head {
    display: flex;
    justify-content: space-between;
    margin: 16px 0 8px;
  }

  .db-backup-file-cell {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .db-backup-file-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .db-backup-modified-tag {
    flex: none;
  }

  .db-backup-panel {
    padding: 14px 16px;
    margin-bottom: 14px;
    border: 1px solid #e5eaf1;
    border-radius: 10px;
  }

  .db-backup-panel-title,
  .db-backup-section-title {
    margin-bottom: 8px;
    font-weight: 600;
    color: #0f172a;
  }

  .db-backup-panel-desc {
    margin-bottom: 10px;
    color: #64748b;
    font-size: 12px;
  }

  .db-backup-pem-input {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
  }

  .db-backup-signing-actions {
    display: flex;
    gap: 8px;
    margin-top: 10px;
  }

  .db-backup-trusted-key-item {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    padding: 10px 0;
    border-bottom: 1px solid #eef2f7;
  }

  .trusted-key-id {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    word-break: break-all;
  }

  .trusted-key-signer {
    margin-top: 4px;
    color: #475569;
    font-size: 12px;
  }

  .trusted-key-actions {
    display: flex;
    gap: 8px;
    flex: none;
  }

  .db-backup-preview-header {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 10px;
  }

  .path-value {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    word-break: break-all;
  }

  .db-backup-upload-option {
    margin-top: 14px;
    padding: 12px 14px;
    border: 1px solid #e5eaf1;
    border-radius: 8px;
  }

  .db-backup-upload-option-title {
    margin-bottom: 8px;
    font-weight: 600;
    color: #0f172a;
  }

  .db-backup-upload-option-label {
    margin-left: 8px;
  }

  .db-backup-instance-risk-confirm {
    margin-top: 14px;
  }

  .db-backup-restore-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 16px;
  }
}

body.dark .sys-settings-db-backup {
  .db-backup-dir-panel,
  .db-backup-panel,
  .db-backup-upload-option {
    border-color: #303030;
    background: #1f1f1f;
  }

  .db-backup-panel-title,
  .db-backup-section-title,
  .db-backup-upload-option-title {
    color: #f0f0f0;
  }
}
</style>
