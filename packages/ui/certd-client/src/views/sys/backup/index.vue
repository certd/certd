<template>
  <fs-page class="page-sys-backup">
    <template #header>
      <div class="title">{{ t("certd.navigation.sysResources.dbBackup") }}</div>
    </template>
    <fs-crud ref="crudRef" v-bind="crudBinding">
      <template #actionbar-left>
        <input
          ref="backupImportInput"
          style="display: none"
          class="db-backup-import-input"
          type="file"
          accept=".zip,.zip.enc,.zip.cdbk,.enc.cdbk,application/zip,application/octet-stream"
          @change="onBackupImportChange"
        />
      </template>
    </fs-crud>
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
          <a-alert class="mt-4" type="info" show-icon :message="t('certd.sys.settings.dbBackup.manualBackupUsesSettings', { dir: resolvedDir || backupDir })" />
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

    <a-modal v-model:open="keyPairModalOpen" :title="t('certd.sys.settings.dbBackup.backupKeyGeneratedTitle')" width="820px" :z-index="1200" :footer="null" @cancel="closeKeyPairModal">
      <div class="sys-settings-db-backup">
        <a-alert class="mb-4" type="warning" show-icon :message="t('certd.sys.settings.dbBackup.backupKeyGeneratedWarning')" />
        <div class="db-backup-section-title">{{ t("certd.sys.settings.dbBackup.backupPublicKey") }}</div>
        <a-textarea class="db-backup-pem-input" :value="generatedKeyPair.publicKey" :rows="4" readonly spellcheck="false" />
        <a-button size="small" class="mt-2" @click="copyPublicKey(generatedKeyPair.publicKey)">{{ t("certd.sys.settings.dbBackup.copyPublicKey") }}</a-button>
        <div class="db-backup-section-title mt-4">{{ t("certd.sys.settings.dbBackup.backupPrivateKey") }}</div>
        <a-textarea class="db-backup-pem-input" :value="generatedKeyPair.privateKey" :rows="6" readonly spellcheck="false" />
        <a-button size="small" class="mt-2" @click="copyGeneratedPrivateKey">{{ t("certd.sys.settings.dbBackup.copyPrivateKey") }}</a-button>
        <div class="helper mt-2">{{ t("certd.sys.settings.dbBackup.backupPrivateKeySaveHelper") }}</div>
        <div class="db-backup-restore-actions">
          <a-button type="primary" @click="closeKeyPairModal">{{ t("certd.sys.settings.dbBackup.close") }}</a-button>
        </div>
      </div>
    </a-modal>

    <a-modal v-model:open="previewModalOpen" :title="t('certd.sys.settings.dbBackup.previewTitle', { name: previewFile?.name || '' })" width="820px" :footer="null" @cancel="closePreviewModal">
      <div class="sys-settings-db-backup">
        <a-spin :spinning="previewLoading">
          <template v-if="previewResult && previewResult.needCredential">
            <a-alert class="mb-4" type="info" show-icon :message="t('certd.sys.settings.dbBackup.encryptedBackupTitle')" :description="t('certd.sys.settings.dbBackup.encryptedBackupDesc')" />
            <a-alert
              v-if="previewResult.envelope"
              class="mb-4"
              type="success"
              show-icon
              :message="t('certd.sys.settings.dbBackup.outerSignatureVerified')"
              :description="
                t('certd.sys.settings.dbBackup.outerSignatureVerifiedDesc', {
                  source: getSignatureSourceLabel(t, previewResult.envelope.signerTrust),
                  instanceId: previewResult.envelope.instanceId,
                  keyId: previewResult.envelope.keyId,
                })
              "
            />
            <BackupCredentialForm v-model:credential="previewCredential" :encryption="previewResult.encryption" />
            <div class="db-backup-restore-actions">
              <a-button @click="closePreviewModal">{{ t("certd.common.cancel") }}</a-button>
              <a-button type="primary" :loading="previewLoading" @click="runPreview">{{ t("certd.sys.settings.dbBackup.decryptPreview") }}</a-button>
            </div>
          </template>
          <template v-else-if="previewResult">
            <a-alert
              v-if="previewResult.envelope"
              class="mb-4"
              type="success"
              show-icon
              :message="t('certd.sys.settings.dbBackup.outerSignatureVerified')"
              :description="
                t('certd.sys.settings.dbBackup.outerSignatureVerifiedDesc', {
                  source: getSignatureSourceLabel(t, previewResult.envelope.signerTrust),
                  instanceId: previewResult.envelope.instanceId,
                  keyId: previewResult.envelope.keyId,
                })
              "
            />
            <a-alert v-else-if="previewResult.format === 'legacy'" class="mb-4" type="info" show-icon :message="t('certd.sys.settings.dbBackup.legacyBackupNoOuterSignature')" />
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
          </template>
          <template v-else>
            <a-empty :description="t('certd.sys.settings.dbBackup.previewEmpty')" />
            <div class="db-backup-restore-actions">
              <a-button @click="closePreviewModal">{{ t("certd.common.cancel") }}</a-button>
              <a-button type="primary" :loading="previewLoading" @click="runPreview">{{ t("certd.sys.settings.dbBackup.retryPreview") }}</a-button>
            </div>
          </template>
        </a-spin>
      </div>
    </a-modal>

    <a-modal v-model:open="restoreModalOpen" :title="t('certd.sys.settings.dbBackup.restoreTitle', { name: restoreFile?.name || '' })" width="860px" :footer="null" :mask-closable="false" @cancel="closeRestoreModal">
      <div class="sys-settings-db-backup">
        <a-spin :spinning="restoreLoading">
          <template v-if="restorePreview && restorePreview.needCredential">
            <a-alert class="mb-4" type="info" show-icon :message="t('certd.sys.settings.dbBackup.encryptedBackupTitle')" :description="t('certd.sys.settings.dbBackup.encryptedBackupDesc')" />
            <a-alert v-if="restoreOuterAlert" class="mb-4" :type="restoreOuterAlert.type" show-icon :message="restoreOuterAlert.message" :description="restoreOuterAlert.description" />
            <BackupCredentialForm v-model:credential="restoreCredential" :encryption="restorePreview.encryption" />
            <div class="db-backup-restore-actions">
              <a-button @click="closeRestoreModal">{{ t("certd.common.cancel") }}</a-button>
              <a-button type="primary" :loading="restoreLoading" @click="runRestorePreview">{{ t("certd.sys.settings.dbBackup.decryptPreview") }}</a-button>
            </div>
          </template>
          <template v-else-if="restorePreview">
            <a-alert v-if="restoreOuterAlert" class="mb-4" :type="restoreOuterAlert.type" show-icon :message="restoreOuterAlert.message" :description="restoreOuterAlert.description" />
            <a-alert v-else-if="restorePreview.format === 'legacy'" class="mb-4" type="info" show-icon :message="t('certd.sys.settings.dbBackup.legacyBackupNoOuterSignature')" />
            <a-alert v-if="restoreInstanceAlert" class="mb-4" :type="restoreInstanceAlert.type" show-icon :message="restoreInstanceAlert.message" :description="restoreInstanceAlert.description" />
            <a-alert v-if="restoreSignatureAlert" class="mb-4" :type="restoreSignatureAlert.type" show-icon :message="restoreSignatureAlert.message" :description="restoreSignatureAlert.description" />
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
              <div v-if="restorePreview.signature?.status === 'untrusted' && restorePreview.signature?.signatureValid === false" class="helper mt-2">
                {{ t("certd.sys.settings.dbBackup.untrustedSignatureUnverifiable") }}
              </div>
            </template>

            <div class="db-backup-upload-option">
              <div class="db-backup-upload-option-title">{{ t("certd.sys.settings.dbBackup.uploadRestoreTitle") }}</div>
              <a-switch v-model:checked="overwriteUploads" />
              <span class="db-backup-upload-option-label">{{ t("certd.sys.settings.dbBackup.overwriteUploads") }}</span>
              <div class="helper">{{ t("certd.sys.settings.dbBackup.uploadRestoreHelper") }}</div>
            </div>
            <div v-if="restoreUnknownSigner" class="db-backup-instance-risk-confirm">
              <a-checkbox v-model:checked="acceptUnknownSignerRisk">{{ t("certd.sys.settings.dbBackup.acceptUnknownSignerRisk") }}</a-checkbox>
            </div>
            <div v-else-if="restoreInstanceCheck?.requiresConfirmation" class="db-backup-instance-risk-confirm">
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
  </fs-page>
</template>

<script setup lang="tsx">
import { computed, onMounted, onUnmounted, reactive, ref } from "vue";
import { Alert, Descriptions, Modal, notification } from "ant-design-vue";
import { useFs } from "@fast-crud/fast-crud";
import { useI18n } from "/src/locales";
import { downloadFileFromBlobPart } from "/@/vben/shared/utils/download";
import { useFormDialog } from "/@/use/use-dialog";
import { useStepUp } from "/@/use/use-step-up";
import { getSecretAccessToken } from "/@/views/certd/access/api";
import * as api from "./api";
import BackupCredentialForm from "./credential-form.vue";
import BackupSettingsForm from "./settings-form.vue";
import createCrudOptions from "./crud";
import { formatSize, formatTime, getBackupSourceColor, getBackupSourceLabel, getSignatureSourceColor, getSignatureSourceLabel } from "./display";

defineOptions({
  name: "SysBackupRestore",
});

const { t } = useI18n();
const { openStepUp } = useStepUp();
const { openFormDialog } = useFormDialog();

const backupDir = ref("certd_backup");
const activeDir = ref("certd_backup");
const resolvedDir = ref("");
const loading = ref(false);
const backupImportInput = ref<HTMLInputElement | null>(null);
const backupImporting = ref(false);
const files = ref<api.DbBackupFileItem[]>([]);
let listRefreshTimer: ReturnType<typeof setInterval> | undefined;
let filesRevision = 0;

const crudContext = {
  getFiles: () => files.value,
  openBackupDialog: () => openBackupDialog(),
  openBackupImportPicker: () => openBackupImportPicker(),
  openScheduleDialog: () => openScheduleDialog(),
  openSigningKeyDialog: () => openSigningKeyDialog(),
  refreshFiles: () => loadFiles(),
  openPreview: (file: api.DbBackupFileItem) => openPreviewDialog(file),
  openRestore: (file: api.DbBackupFileItem) => openRestoreDialog(file),
  downloadFile: (file: api.DbBackupFileItem) => downloadBackupFile(file),
  deleteFile: (file: api.DbBackupFileItem) => onDeleteBackupFile(file),
};
const { crudBinding, crudRef, crudExpose } = useFs({ createCrudOptions, context: crudContext });

async function loadFiles() {
  if (loading.value) {
    return;
  }
  loading.value = true;
  const revision = filesRevision;
  try {
    const res = await api.ListDbBackupFiles(activeDir.value);
    if (revision !== filesRevision) {
      return;
    }
    resolvedDir.value = res?.resolvedDir || res?.dir || "";
    files.value = res?.files || [];
    crudExpose.doRefresh();
  } catch (e: any) {
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.listFailed") });
  } finally {
    loading.value = false;
  }
}

function openBackupImportPicker() {
  backupImportInput.value?.click();
}

async function onBackupImportChange(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) {
    return;
  }
  backupImporting.value = true;
  try {
    await openStepUp(t("certd.sys.settings.dbBackup.importStepUpTitle"), t("certd.sys.settings.dbBackup.importStepUpDesc"), async () => {
      try {
        const result = await api.ImportDbBackupFile(file, getSecretAccessToken());
        notification.success({ message: t("certd.sys.settings.dbBackup.importSuccess", { filename: result.filename }) });
        await loadFiles();
      } catch (e: any) {
        notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.importFailed") });
      }
    });
  } finally {
    backupImporting.value = false;
  }
}

async function downloadBackupFile(file: api.DbBackupFileItem) {
  try {
    const response = await api.DownloadDbBackupFile({ dir: activeDir.value, filename: file.name });
    if (response.data.type.startsWith("application/json")) {
      let errorMessage = t("certd.sys.settings.dbBackup.downloadFailed");
      try {
        const errorBody = JSON.parse(await response.data.text()) as { msg?: string; message?: string };
        errorMessage = errorBody.msg || errorBody.message || errorMessage;
      } catch (e) {
        // Keep the localized fallback for non-JSON error payloads.
      }
      throw new Error(errorMessage);
    }
    downloadFileFromBlobPart({ fileName: file.name, source: response.data });
  } catch (e: any) {
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.downloadFailed") });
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
  if (backupRunning.value) {
    return;
  }
  backupRunning.value = true;
  try {
    const task = await api.RunDbBackup({ dir: activeDir.value });
    if (!files.value.some(file => file.taskId === task.taskId)) {
      filesRevision += 1;
      files.value = [{ ...task, backupSource: "manual" }, ...files.value];
      void crudExpose.doRefresh();
    }
    backupModalOpen.value = false;
  } catch (e: any) {
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.backupFailed") });
  } finally {
    backupRunning.value = false;
  }
}

const scheduleLoading = ref(false);
const scheduleForm = reactive({
  backupDir: "certd_backup",
  resolvedDir: "",
  cron: "",
  filePrefix: "Certd_db_backup",
  withUpload: true,
  encryption: "none" as api.DbBackupEncryption,
  backupKey: "",
  backupPassword: "",
  hasBackupPassword: false,
  backupPasswordInvalid: false,
  pgDumpPath: "",
  retainDays: 0,
  maxBackupCount: 0,
});

function secureRandomInt(max: number) {
  if (!globalThis.crypto?.getRandomValues) {
    throw new Error(t("certd.sys.settings.dbBackup.webCryptoUnavailable"));
  }
  const limit = Math.floor(0x100000000 / max) * max;
  const buffer = new Uint32Array(1);
  while (true) {
    globalThis.crypto.getRandomValues(buffer);
    if (buffer[0] < limit) {
      return buffer[0] % max;
    }
  }
}

function generateRandomPassword(length = 24) {
  const groups = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnopqrstuvwxyz", "23456789", "@#%^*-_=+"];
  const allChars = groups.join("");
  const chars: string[] = groups.map(group => group[secureRandomInt(group.length)]);
  while (chars.length < length) {
    chars.push(allChars[secureRandomInt(allChars.length)]);
  }
  for (let index = chars.length - 1; index > 0; index--) {
    const swapIndex = secureRandomInt(index + 1);
    [chars[index], chars[swapIndex]] = [chars[swapIndex], chars[index]];
  }
  return chars.join("");
}

function onGenerateBackupPassword() {
  try {
    scheduleForm.backupPassword = generateRandomPassword(24);
    notification.success({ message: t("certd.sys.settings.dbBackup.randomPasswordGenerated") });
  } catch (e: any) {
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.generateRandomPasswordFailed") });
  }
}

function evaluatePasswordStrength(password: string): "" | "weak" | "medium" | "strong" {
  if (!password) {
    return "";
  }
  let score = 0;
  if (password.length >= 12) {
    score++;
  }
  if (password.length >= 16) {
    score++;
  }
  if (/[a-z]/.test(password) && /[A-Z]/.test(password)) {
    score++;
  }
  if (/\d/.test(password)) {
    score++;
  }
  if (/[^A-Za-z0-9]/.test(password)) {
    score++;
  }
  if (score <= 2) {
    return "weak";
  }
  if (score <= 3) {
    return "medium";
  }
  return "strong";
}

function passwordStrengthLabel(level: string) {
  if (level === "weak") {
    return t("certd.sys.settings.dbBackup.passwordStrengthWeak");
  }
  if (level === "medium") {
    return t("certd.sys.settings.dbBackup.passwordStrengthMedium");
  }
  if (level === "strong") {
    return t("certd.sys.settings.dbBackup.passwordStrengthStrong");
  }
  return "-";
}

const schedulePasswordStrength = computed(() => evaluatePasswordStrength(scheduleForm.backupPassword));

async function loadBackupSettings() {
  const res = await api.GetDbBackupSchedule();
  backupDir.value = res.backupDir || "certd_backup";
  activeDir.value = backupDir.value;
  resolvedDir.value = res.resolvedDir || "";
  scheduleForm.backupDir = backupDir.value;
  scheduleForm.resolvedDir = resolvedDir.value;
  scheduleForm.cron = res.cron || "";
  scheduleForm.filePrefix = res.filePrefix || "Certd_db_backup";
  scheduleForm.withUpload = res.withUpload !== false;
  scheduleForm.encryption = res.encryption;
  scheduleForm.backupKey = res.backupKey || "";
  scheduleForm.backupPassword = "";
  scheduleForm.hasBackupPassword = res.hasBackupPassword === true;
  scheduleForm.backupPasswordInvalid = res.backupPasswordInvalid === true;
  scheduleForm.pgDumpPath = res.pgDumpPath || "";
  scheduleForm.retainDays = Number(res.retainDays || 0);
  scheduleForm.maxBackupCount = Number(res.maxBackupCount || 0);
}

async function openScheduleDialog() {
  if (scheduleLoading.value) {
    return;
  }
  scheduleLoading.value = true;
  try {
    await Promise.all([loadBackupInfo(), loadBackupSettings()]);
    await openFormDialog({
      title: t("certd.sys.settings.dbBackup.scheduleTitle"),
      columns: {},
      noneForm: true,
      wrapper: {
        width: 720,
        destroyOnClose: true,
        buttons: {
          reset: { show: false },
          ok: { text: t("certd.common.save") },
          cancel: { text: t("certd.common.cancel") },
        },
        onClosed() {
          scheduleForm.backupPassword = "";
        },
      },
      body: () => (
        <BackupSettingsForm
          modelValue={scheduleForm}
          pgDumpPathRequired={backupInfo.value?.pgDumpPathRequired}
          keyGenerating={keyGenerating.value}
          schedulePasswordStrength={schedulePasswordStrength.value}
          strengthLabel={passwordStrengthLabel(schedulePasswordStrength.value)}
          onGenerateKey={onGenerateBackupKey}
          onGeneratePassword={onGenerateBackupPassword}
        />
      ),
      onSubmit: submitSchedule,
    });
  } catch (e: any) {
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.scheduleLoadFailed") });
  } finally {
    scheduleLoading.value = false;
  }
}

async function submitSchedule() {
  const { encryption } = scheduleForm;
  const backupKey = scheduleForm.backupKey.trim();
  const canKeepPassword = scheduleForm.hasBackupPassword && !scheduleForm.backupPasswordInvalid;
  if (encryption === "key" && !backupKey) {
    notification.warning({ message: t("certd.sys.settings.dbBackup.encryptionKeyRequired") });
    return false;
  }
  if (encryption === "password" && !scheduleForm.backupPassword && !canKeepPassword) {
    notification.warning({ message: t("certd.sys.settings.dbBackup.encryptionPasswordRequired") });
    return false;
  }
  if (backupInfo.value?.pgDumpPathRequired && !scheduleForm.pgDumpPath.trim()) {
    notification.warning({ message: t("certd.sys.settings.dbBackup.pgDumpNotFound") });
    return false;
  }
  return await openStepUp(t("certd.sys.settings.dbBackup.scheduleStepUpTitle"), t("certd.sys.settings.dbBackup.scheduleStepUpDesc"), async () => {
    const verifyToken = getSecretAccessToken();
    const res = await api.SaveDbBackupSchedule({
      backupDir: scheduleForm.backupDir.trim(),
      cron: scheduleForm.cron || "",
      filePrefix: scheduleForm.filePrefix,
      withUpload: scheduleForm.withUpload,
      encryption,
      backupKey: encryption === "key" ? backupKey : undefined,
      backupPassword: encryption === "password" ? scheduleForm.backupPassword || undefined : undefined,
      pgDumpPath: scheduleForm.pgDumpPath.trim(),
      retainDays: Number(scheduleForm.retainDays || 0),
      maxBackupCount: Number(scheduleForm.maxBackupCount || 0),
      verifyToken,
    });
    backupDir.value = res.backupDir || scheduleForm.backupDir;
    activeDir.value = backupDir.value;
    resolvedDir.value = res.resolvedDir || "";
    notification.success({ message: t("certd.sys.settings.dbBackup.scheduleSaveSuccess") });
    await loadFiles();
  });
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
const previewCredential = ref<api.DbBackupCredentialOptions>({
  password: "",
  privateKey: "",
  privateKeyPassphrase: "",
});
const manifest = computed(() => previewResult.value?.manifest || null);
const summary = computed(() => manifest.value?.database_summary || null);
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

async function runPreview() {
  if (!previewFile.value) {
    return;
  }
  previewLoading.value = true;
  try {
    const res = await api.PreviewDbBackup({
      dir: activeDir.value,
      filename: previewFile.value.name,
      password: previewCredential.value.password || undefined,
      privateKey: previewCredential.value.privateKey.trim() || undefined,
      privateKeyPassphrase: previewCredential.value.privateKeyPassphrase || undefined,
    });
    previewResult.value = res;
    if (res?.signatureSource) {
      previewFile.value.source = res.signatureSource;
    }
  } catch (e: any) {
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.previewFailed") });
  } finally {
    previewLoading.value = false;
  }
}

function closePreviewModal() {
  previewModalOpen.value = false;
  previewCredential.value = {
    password: "",
    privateKey: "",
    privateKeyPassphrase: "",
  };
}

async function openPreviewDialog(file: api.DbBackupFileItem) {
  previewModalOpen.value = true;
  previewFile.value = file;
  previewResult.value = null;
  previewCredential.value = {
    password: "",
    privateKey: "",
    privateKeyPassphrase: "",
  };
  await runPreview();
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
const restoreCredential = ref<api.DbBackupCredentialOptions>({
  password: "",
  privateKey: "",
  privateKeyPassphrase: "",
});
const overwriteUploads = ref(false);
const acceptInstanceMismatchRisk = ref(false);
const acceptUnknownSignerRisk = ref(false);
const restoreManifest = computed(() => restorePreview.value?.manifest || null);
const restoreSummary = computed(() => restoreManifest.value?.database_summary || null);
const restoreInstanceCheck = computed(() => restorePreview.value?.instanceCheck || null);
const restoreUnknownSigner = computed(() => {
  const envelope = restorePreview.value?.envelope;
  if (envelope?.signerTrust === "unknown") {
    return true;
  }
  return restorePreview.value?.signature?.status === "untrusted";
});
const restoreOuterAlert = computed(() => {
  const envelope = restorePreview.value?.envelope;
  if (!envelope) {
    return null;
  }
  const sourceUnknown = envelope.signerTrust === "unknown";
  return {
    type: sourceUnknown ? ("warning" as const) : ("success" as const),
    message: t(sourceUnknown ? "certd.sys.settings.dbBackup.outerSignatureUnknownSourceTitle" : "certd.sys.settings.dbBackup.outerSignatureVerified"),
    description: t("certd.sys.settings.dbBackup.outerSignatureVerifiedDesc", {
      source: getSignatureSourceLabel(t, envelope.signerTrust),
      instanceId: envelope.instanceId,
      keyId: envelope.keyId,
    }),
  };
});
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
      type: "error" as const,
      message: t("certd.sys.settings.dbBackup.signatureInvalidTitle"),
      description: t("certd.sys.settings.dbBackup.signatureInvalidBlockedDesc"),
    };
  }
  if (status === "unsigned") {
    return {
      type: "error" as const,
      message: t("certd.sys.settings.dbBackup.signatureUnsignedTitle"),
      description: t("certd.sys.settings.dbBackup.signatureUnsignedBlockedDesc"),
    };
  }
  if (status === "untrusted") {
    return {
      type: "warning" as const,
      message: t("certd.sys.settings.dbBackup.untrustedKeyTitle"),
      description: t("certd.sys.settings.dbBackup.untrustedKeyDesc"),
    };
  }
  return null;
});
const restoreDisabled = computed(() => {
  const preview = restorePreview.value;
  if (!preview) {
    return true;
  }
  const signatureStatus = preview.signature?.status;
  if (signatureStatus !== "valid" && signatureStatus !== "untrusted") {
    return true;
  }
  if (signatureStatus === "untrusted" && preview.signature?.signatureValid === false) {
    return true;
  }
  if (restoreUnknownSigner.value && !acceptUnknownSignerRisk.value) {
    return true;
  }
  if (!restoreUnknownSigner.value && restoreInstanceCheck.value?.requiresConfirmation === true && !acceptInstanceMismatchRisk.value) {
    return true;
  }
  return false;
});

function resetRestoreState() {
  restorePreview.value = null;
  overwriteUploads.value = false;
  acceptInstanceMismatchRisk.value = false;
  acceptUnknownSignerRisk.value = false;
  restoreCredential.value = {
    password: "",
    privateKey: "",
    privateKeyPassphrase: "",
  };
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
  acceptInstanceMismatchRisk.value = false;
  acceptUnknownSignerRisk.value = false;
  try {
    const res = await api.PreviewDbBackup({
      dir: activeDir.value,
      filename: restoreFile.value.name,
      password: restoreCredential.value.password || undefined,
      privateKey: restoreCredential.value.privateKey.trim() || undefined,
      privateKeyPassphrase: restoreCredential.value.privateKeyPassphrase || undefined,
    });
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
        password: restoreCredential.value.password || undefined,
        privateKey: restoreCredential.value.privateKey.trim() || undefined,
        privateKeyPassphrase: restoreCredential.value.privateKeyPassphrase || undefined,
        overwriteUploads: overwriteUploads.value,
        acceptInstanceMismatchRisk: acceptInstanceMismatchRisk.value,
        acceptUnknownSignerRisk: acceptUnknownSignerRisk.value,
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
  let stepUpDesc = t("certd.sys.settings.dbBackup.restoreStepUpDesc");
  if (restoreUnknownSigner.value) {
    stepUpDesc = t("certd.sys.settings.dbBackup.restoreStepUpUnknownSignerDesc");
  } else if (restoreInstanceCheck.value?.requiresConfirmation) {
    stepUpDesc = t("certd.sys.settings.dbBackup.restoreStepUpMismatchDesc");
  }
  await openStepUp(t("certd.sys.settings.dbBackup.restoreStepUpTitle"), stepUpDesc, doRestore);
}

const keyPairModalOpen = ref(false);
const keyGenerating = ref(false);
const generatedKeyPair = reactive({
  publicKey: "",
  privateKey: "",
});

function arrayBufferToBase64(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

function formatPem(base64: string, label: string) {
  const lines = base64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`;
}

async function generateBackupRsaKeyPair() {
  if (!globalThis.crypto?.subtle) {
    throw new Error(t("certd.sys.settings.dbBackup.webCryptoUnavailable"));
  }
  const keyPair = await globalThis.crypto.subtle.generateKey(
    {
      name: "RSA-OAEP",
      modulusLength: 3072,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["encrypt", "decrypt"]
  );
  const [spki, pkcs8] = await Promise.all([globalThis.crypto.subtle.exportKey("spki", keyPair.publicKey), globalThis.crypto.subtle.exportKey("pkcs8", keyPair.privateKey)]);
  return {
    publicKey: formatPem(arrayBufferToBase64(spki), "PUBLIC KEY"),
    privateKey: formatPem(arrayBufferToBase64(pkcs8), "PRIVATE KEY"),
  };
}

async function onGenerateBackupKey() {
  keyGenerating.value = true;
  try {
    const pair = await generateBackupRsaKeyPair();
    generatedKeyPair.publicKey = pair.publicKey;
    generatedKeyPair.privateKey = pair.privateKey;
    scheduleForm.backupKey = pair.publicKey;
    keyPairModalOpen.value = true;
  } catch (e: any) {
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.generateBackupKeyFailed") });
  } finally {
    keyGenerating.value = false;
  }
}

function closeKeyPairModal() {
  keyPairModalOpen.value = false;
  generatedKeyPair.publicKey = "";
  generatedKeyPair.privateKey = "";
}

async function copyGeneratedPrivateKey() {
  try {
    await navigator.clipboard.writeText(generatedKeyPair.privateKey);
    notification.success({ message: t("certd.sys.settings.dbBackup.backupPrivateKeyCopied") });
  } catch (e) {
    notification.error({ message: t("certd.sys.settings.dbBackup.backupPrivateKeyCopyFailed") });
  }
}

onMounted(async () => {
  listRefreshTimer = setInterval(() => {
    if (files.value.some(file => file.status === "running")) {
      void loadFiles();
    }
  }, 2000);
  try {
    await loadBackupSettings();
  } catch (e: any) {
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.scheduleLoadFailed") });
  }
  await loadFiles();
});

onUnmounted(() => clearInterval(listRefreshTimer));
</script>

<style lang="less">
.page-sys-backup {
  display: flex;
  min-height: 0;

  .fs-page-content {
    display: flex;
    flex: 1;
    min-height: 0;
  }

  .sys-settings-db-backup {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    max-width: none;
    overflow: auto;
    padding: 20px;
  }

  .title {
    font-size: 18px;
    font-weight: 600;
  }
}

.sys-settings-db-backup {
  width: 100%;
  box-sizing: border-box;

  .db-backup-import-input {
    display: none;
  }

  .db-backup-resolved-path {
    display: inline-block;
    max-width: 520px;
    color: #64748b;
    font-size: 12px;
    overflow-wrap: anywhere;
  }

  .db-backup-list-title {
    color: #64748b;
    font-size: 12px;
    white-space: nowrap;
  }

  .db-backup-crud-wrap {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
  }

  .db-backup-crud-wrap fs-crud {
    flex: 1;
    min-height: 0;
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

  .db-backup-schedule-section {
    padding-top: 16px;
    border-top: 1px solid #e5eaf1;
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

  .db-backup-key-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
  }
}

body.dark .sys-settings-db-backup {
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

  .db-backup-schedule-section {
    border-color: #303030;
  }
}
</style>
