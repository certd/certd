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
      width="720px"
      @ok="submitBackup"
      @cancel="onBackupModalCancel"
    >
      <div class="sys-settings-db-backup">
        <div class="db-backup-manual-content">
          <a-spin :spinning="backupInfoLoading">
            <a-descriptions class="db-backup-descriptions db-backup-manual-info" bordered :column="backupInfo?.dbType === 'postgres' ? 2 : 1" size="small">
              <a-descriptions-item :label="t('certd.sys.settings.dbBackup.currentDatabase')">{{ backupDbTypeLabel }}</a-descriptions-item>
              <a-descriptions-item v-if="backupInfo?.dbType === 'postgres'" :label="t('certd.sys.settings.dbBackup.pgDumpStatus')">{{ pgDumpStatusLabel }}</a-descriptions-item>
            </a-descriptions>
          </a-spin>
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
              <RsaKeyGenerator v-model:value="backupForm.backupKey" verify-url="/sys/settings/db-backup/verifyKeyPair" record-url="/sys/settings/db-backup/signingKey/recordEncryption" />
              <div class="helper">{{ t("certd.sys.settings.dbBackup.rsaPublicKeyHelper") }}</div>
            </a-form-item>
            <a-form-item v-if="backupInfo?.pgDumpPathRequired" :label="t('certd.sys.settings.dbBackup.pgDumpPath')">
              <a-input v-model:value="backupForm.pgDumpPath" :placeholder="t('certd.sys.settings.dbBackup.pgDumpPathPlaceholder')" />
              <div class="helper">{{ t("certd.sys.settings.dbBackup.pgDumpNotFound") }}</div>
            </a-form-item>
          </a-form>
        </div>
      </div>
    </a-modal>

    <a-modal
      v-model:open="scheduleModalOpen"
      :title="t('certd.sys.settings.dbBackup.scheduleTitle')"
      :confirm-loading="scheduleSaving"
      :ok-text="t('certd.common.save')"
      :cancel-text="t('certd.common.cancel')"
      width="760px"
      @ok="submitSchedule"
      @cancel="onScheduleModalCancel"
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
            <a-form-item :label="t('certd.sys.settings.dbBackup.zipPassword')">
              <a-input-password
                v-model:value="scheduleForm.backupPassword"
                autocomplete="new-password"
                :placeholder="scheduleInfo?.hasBackupPassword ? t('certd.sys.settings.dbBackup.scheduleKeepPasswordPlaceholder') : t('certd.sys.settings.dbBackup.zipPasswordPlaceholder')"
              />
              <a-checkbox v-if="scheduleInfo?.hasBackupPassword" v-model:checked="scheduleForm.clearBackupPassword" class="mt-2">
                {{ t("certd.sys.settings.dbBackup.scheduleClearPassword") }}
              </a-checkbox>
              <div class="helper">{{ t("certd.sys.settings.dbBackup.zipPasswordHelper") }}</div>
            </a-form-item>
            <a-form-item :label="t('certd.sys.settings.dbBackup.rsaPublicKey')">
              <RsaKeyGenerator v-model:value="scheduleForm.backupKey" verify-url="/sys/settings/db-backup/verifyKeyPair" record-url="/sys/settings/db-backup/signingKey/recordEncryption" />
              <div class="helper">{{ t("certd.sys.settings.dbBackup.rsaPublicKeyHelper") }}</div>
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

    <a-modal v-model:open="signingKeyModalOpen" :title="t('certd.sys.settings.dbBackup.signingKeysTitle')" width="960px" :footer="null">
      <div class="sys-settings-db-backup">
        <div class="db-backup-signing-content">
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
                  <a-button size="small" @click="downloadPublicKey(signingKeys.local)">{{ t("certd.sys.settings.dbBackup.exportPublicKey") }}</a-button>
                </div>
              </template>
              <a-alert v-else type="info" show-icon :message="t('certd.sys.settings.dbBackup.localSigningKeyNotGenerated')" />
            </div>

            <div class="db-backup-panel">
              <div class="db-backup-panel-head">
                <div class="db-backup-panel-title">{{ t("certd.sys.settings.dbBackup.trustedSigningKeys") }} ({{ otherPublicKeys.length }})</div>
              </div>
              <div v-if="otherPublicKeys.length" class="db-backup-trusted-key-list">
                <div v-for="item in otherPublicKeys" :key="item.keyId" class="db-backup-trusted-key-item">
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
                        <a-tag v-if="item.usage === 'encryption'" class="trusted-key-tag" color="green">{{ t("certd.sys.settings.dbBackup.sourceLocal") }}</a-tag>
                        <span>{{ item.signer }}</span>
                        <span v-if="item.remark"> · {{ item.remark }}</span>
                        <span v-else class="trusted-key-no-remark"> · {{ t("certd.sys.settings.dbBackup.noRemark") }}</span>
                      </div>
                    </template>
                  </div>
                  <div v-if="editingTrustedKeyId !== item.keyId" class="trusted-key-actions">
                    <a-button v-if="item.usage === 'encryption'" size="small" @click="copyPublicKey(item.publicKeyPem)">{{ t("certd.sys.settings.dbBackup.copyPublicKey") }}</a-button>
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
      </div>
    </a-modal>

    <a-modal v-model:open="restoreModalOpen" :title="t('certd.sys.settings.dbBackup.restoreTitle', { name: restoreFile?.name || '' })" width="880px" :footer="null" :mask-closable="false" @cancel="closeRestoreModal">
      <div class="sys-settings-db-backup">
        <div class="db-backup-restore-content">
          <a-spin :spinning="restoreLoading">
            <div v-if="restoreLoading" class="db-backup-restore-loading">{{ t("certd.sys.settings.dbBackup.previewing") }}</div>

            <template v-else-if="restoreNeedEncryption === 'password'">
              <div class="db-backup-basic-info">
                <div class="db-backup-panel-title">{{ t("certd.sys.settings.dbBackup.basicInfoTitle") }}</div>
                <a-descriptions class="db-backup-descriptions" bordered :column="2" size="small">
                  <a-descriptions-item :label="t('certd.sys.settings.dbBackup.fileName')" :span="2">
                    <span class="file-name">{{ restoreFile?.name }}</span>
                  </a-descriptions-item>
                  <a-descriptions-item :label="t('certd.sys.settings.dbBackup.fileSize')">{{ formatSize(restoreFile?.size) }}</a-descriptions-item>
                  <a-descriptions-item :label="t('certd.sys.settings.dbBackup.fileMtime')">{{ formatTime(restoreFile?.mtime) }}</a-descriptions-item>
                  <a-descriptions-item :label="t('certd.sys.settings.dbBackup.encryption')">
                    <a-tag :color="getEncryptionColor(restoreFileEncryption)">{{ getEncryptionLabel(t, restoreFileEncryption) }}</a-tag>
                  </a-descriptions-item>
                  <a-descriptions-item :label="t('certd.sys.settings.dbBackup.backupSource')">
                    <a-tag :color="getBackupSourceColor(restoreFile?.backupSource)">{{ getBackupSourceLabel(t, restoreFile?.backupSource) }}</a-tag>
                  </a-descriptions-item>
                  <a-descriptions-item :label="t('certd.sys.settings.dbBackup.signatureSource')" :span="2">
                    <a-tag :color="getSignatureSourceColor(restoreFile?.source)">{{ getSignatureSourceLabel(t, restoreFile?.source) }}</a-tag>
                  </a-descriptions-item>
                </a-descriptions>
              </div>
              <a-alert class="mb-4" type="warning" show-icon :message="t('certd.sys.settings.dbBackup.detectedPasswordEncryption')" :description="t('certd.sys.settings.dbBackup.detectedPasswordEncryptionDesc')" />
              <div class="db-backup-credential-panel">
                <a-form layout="vertical">
                  <a-form-item :label="t('certd.sys.settings.dbBackup.zipPassword')">
                    <a-input-password v-model:value="restoreCreds.password" autocomplete="off" :placeholder="t('certd.sys.settings.dbBackup.zipPasswordPlaceholder')" />
                  </a-form-item>
                  <div class="db-backup-credential-actions">
                    <a-button type="primary" :loading="restoreLoading" @click="runPreview">{{ t("certd.sys.settings.dbBackup.decryptPreview") }}</a-button>
                    <a-button @click="closeRestoreModal">{{ t("certd.common.cancel") }}</a-button>
                  </div>
                </a-form>
              </div>
            </template>

            <template v-else-if="restoreNeedEncryption === 'key'">
              <div class="db-backup-basic-info">
                <div class="db-backup-panel-title">{{ t("certd.sys.settings.dbBackup.basicInfoTitle") }}</div>
                <a-descriptions class="db-backup-descriptions" bordered :column="2" size="small">
                  <a-descriptions-item :label="t('certd.sys.settings.dbBackup.fileName')" :span="2">
                    <span class="file-name">{{ restoreFile?.name }}</span>
                  </a-descriptions-item>
                  <a-descriptions-item :label="t('certd.sys.settings.dbBackup.fileSize')">{{ formatSize(restoreFile?.size) }}</a-descriptions-item>
                  <a-descriptions-item :label="t('certd.sys.settings.dbBackup.fileMtime')">{{ formatTime(restoreFile?.mtime) }}</a-descriptions-item>
                  <a-descriptions-item :label="t('certd.sys.settings.dbBackup.encryption')">
                    <a-tag :color="getEncryptionColor(restoreFileEncryption)">{{ getEncryptionLabel(t, restoreFileEncryption) }}</a-tag>
                  </a-descriptions-item>
                  <a-descriptions-item :label="t('certd.sys.settings.dbBackup.backupSource')">
                    <a-tag :color="getBackupSourceColor(restoreFile?.backupSource)">{{ getBackupSourceLabel(t, restoreFile?.backupSource) }}</a-tag>
                  </a-descriptions-item>
                  <a-descriptions-item :label="t('certd.sys.settings.dbBackup.signatureSource')" :span="2">
                    <a-tag :color="getSignatureSourceColor(restoreFile?.source)">{{ getSignatureSourceLabel(t, restoreFile?.source) }}</a-tag>
                  </a-descriptions-item>
                </a-descriptions>
              </div>
              <a-alert class="mb-4" type="warning" show-icon :message="t('certd.sys.settings.dbBackup.detectedKeyEncryption')" :description="t('certd.sys.settings.dbBackup.detectedKeyEncryptionDesc')" />
              <div class="db-backup-credential-panel">
                <a-form layout="vertical">
                  <a-form-item :label="t('certd.sys.settings.dbBackup.privateKey')">
                    <a-textarea v-model:value="restoreCreds.privateKey" class="db-backup-pem-input" :rows="6" spellcheck="false" :placeholder="t('certd.sys.settings.dbBackup.privateKeyPlaceholder')" />
                    <div class="helper">{{ t("certd.sys.settings.dbBackup.privateKeyHelper") }}</div>
                  </a-form-item>
                  <a-form-item :label="t('certd.sys.settings.dbBackup.privateKeyPassphrase')">
                    <a-input-password v-model:value="restoreCreds.privateKeyPassphrase" autocomplete="off" :placeholder="t('certd.sys.settings.dbBackup.privateKeyPassphrasePlaceholder')" />
                    <div class="helper">{{ t("certd.sys.settings.dbBackup.privateKeyPassphraseHelper") }}</div>
                  </a-form-item>
                  <div class="db-backup-credential-actions">
                    <a-button type="primary" :loading="restoreLoading" @click="runPreview">{{ t("certd.sys.settings.dbBackup.decryptPreview") }}</a-button>
                    <a-button @click="closeRestoreModal">{{ t("certd.common.cancel") }}</a-button>
                  </div>
                </a-form>
              </div>
            </template>

            <template v-else-if="restorePreview">
              <a-alert
                v-if="instanceCheck?.status === 'different'"
                class="mb-4"
                type="error"
                show-icon
                :message="t('certd.sys.settings.dbBackup.instanceCheckDifferentTitle')"
                :description="t('certd.sys.settings.dbBackup.instanceCheckDifferentDesc')"
              />
              <a-alert
                v-else-if="instanceCheck?.status === 'key_changed'"
                class="mb-4"
                type="warning"
                show-icon
                :message="t('certd.sys.settings.dbBackup.instanceCheckKeyChangedTitle')"
                :description="t('certd.sys.settings.dbBackup.instanceCheckKeyChangedDesc')"
              />
              <a-alert
                v-else-if="instanceCheck?.status === 'unknown'"
                class="mb-4"
                type="warning"
                show-icon
                :message="t('certd.sys.settings.dbBackup.instanceCheckUnknownTitle')"
                :description="t('certd.sys.settings.dbBackup.instanceCheckUnknownDesc')"
              />
              <a-alert
                v-if="signatureBlockedStatus === 'invalid'"
                class="mb-4"
                type="error"
                show-icon
                :message="t('certd.sys.settings.dbBackup.signatureInvalidTitle')"
                :description="t('certd.sys.settings.dbBackup.signatureInvalidBlockedDesc')"
              />
              <a-alert
                v-else-if="signatureBlockedStatus === 'unsigned'"
                class="mb-4"
                type="warning"
                show-icon
                :message="t('certd.sys.settings.dbBackup.signatureUnsignedTitle')"
                :description="t('certd.sys.settings.dbBackup.signatureUnsignedBlockedDesc')"
              />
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
                  <div class="db-backup-panel-title">{{ t("certd.sys.settings.dbBackup.untrustedKeyInfo") }}</div>
                  <a-descriptions class="db-backup-descriptions" bordered :column="2" size="small">
                    <a-descriptions-item :label="t('certd.sys.settings.dbBackup.keyId')">
                      <span class="path-value">{{ untrustedSignature.keyId || "-" }}</span>
                    </a-descriptions-item>
                    <a-descriptions-item :label="t('certd.sys.settings.dbBackup.signer')">{{ untrustedSignature.signer || "-" }}</a-descriptions-item>
                    <a-descriptions-item :label="t('certd.sys.settings.dbBackup.instanceId')">{{ untrustedSignature.instanceId || "-" }}</a-descriptions-item>
                  </a-descriptions>
                  <template v-if="untrustedSignature.publicKeyPem">
                    <a-textarea class="db-backup-pem-input mt-3" :value="untrustedSignature.publicKeyPem" :rows="4" readonly spellcheck="false" />
                    <a-input v-model:value="trustKeyRemark" class="mt-3" :maxlength="200" :placeholder="t('certd.sys.settings.dbBackup.trustKeyRemarkPlaceholder')" />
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
              <div v-if="instanceCheck?.requiresConfirmation" class="db-backup-instance-risk-confirm">
                <a-checkbox v-model:checked="acceptInstanceMismatchRisk">{{ t("certd.sys.settings.dbBackup.acceptInstanceMismatchRisk") }}</a-checkbox>
              </div>
              <div class="db-backup-restore-actions">
                <a-button @click="closeRestoreModal">{{ t("certd.common.cancel") }}</a-button>
                <a-button
                  type="primary"
                  danger
                  :loading="restoreRunning"
                  :disabled="untrustedSignature != null || signatureBlocked || (instanceCheck?.requiresConfirmation && !acceptInstanceMismatchRisk)"
                  @click="confirmRestore"
                >
                  {{ t("certd.sys.settings.dbBackup.confirmRestore") }}
                </a-button>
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
      </div>
    </a-modal>
  </div>
</template>

<script setup lang="tsx">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import { Alert, Descriptions, Modal, notification } from "ant-design-vue";
import { useFs } from "@fast-crud/fast-crud";
import { useI18n } from "/src/locales";
import RsaKeyGenerator from "/@/components/plugins/common/rsa-key-generator.vue";
import CronEditor from "/@/components/cron-editor/index.vue";
import { useStepUp } from "/@/use/use-step-up";
import { getSecretAccessToken } from "/@/views/certd/access/api";
import * as api from "./api";
import createCrudOptions from "./crud";
import { canExportBackup, formatSize, formatTime, getBackupSourceColor, getBackupSourceLabel, getEncryptionColor, getEncryptionLabel, getSignatureSourceColor, getSignatureSourceLabel } from "./display";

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
  openRestore: (file: api.DbBackupFileItem) => openRestoreDialog(file),
  deleteFile: (file: api.DbBackupFileItem) => onDeleteBackupFile(file),
  exportFile: (file: api.DbBackupFileItem) => onExportBackupFile(file),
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
    // 读取失败时沿用本地缓存目录，列表和删除仍由服务端配置校验
  }
}

function renderBackupConfirmContent(file: api.DbBackupFileItem, desc: string, type: "warning" | "info") {
  return (
    <div class="sys-settings-db-backup db-backup-confirm-modal">
      <Alert type={type} showIcon message={desc} class="db-backup-confirm-alert" />
      <Descriptions class="db-backup-descriptions" bordered column={1} size="small">
        <Descriptions.Item label={t("certd.sys.settings.dbBackup.fileName")}>
          <span class="path-value">{file.name}</span>
        </Descriptions.Item>
        <Descriptions.Item label={t("certd.sys.settings.dbBackup.fileSize")}>{formatSize(file.size)}</Descriptions.Item>
        <Descriptions.Item label={t("certd.sys.settings.dbBackup.fileMtime")}>{formatTime(file.mtime)}</Descriptions.Item>
        <Descriptions.Item label={t("certd.sys.settings.dbBackup.encryption")}>{getEncryptionLabel(t, file.encryption)}</Descriptions.Item>
        <Descriptions.Item label={t("certd.sys.settings.dbBackup.backupSource")}>{getBackupSourceLabel(t, file.backupSource)}</Descriptions.Item>
        <Descriptions.Item label={t("certd.sys.settings.dbBackup.signatureSource")}>{getSignatureSourceLabel(t, file.source)}</Descriptions.Item>
      </Descriptions>
    </div>
  );
}

function onDeleteBackupFile(file: api.DbBackupFileItem) {
  Modal.confirm({
    title: t("certd.sys.settings.dbBackup.deleteConfirmTitle"),
    width: 560,
    content: renderBackupConfirmContent(file, t("certd.sys.settings.dbBackup.deleteConfirmDesc"), "warning"),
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
    width: 560,
    content: renderBackupConfirmContent(file, t("certd.sys.settings.dbBackup.exportConfirmContent"), "warning"),
    okText: t("certd.sys.settings.dbBackup.exportEncrypted"),
    cancelText: t("certd.common.cancel"),
    async onOk() {
      await openStepUp(t("certd.sys.settings.dbBackup.exportStepUpTitle"), t("certd.sys.settings.dbBackup.exportStepUpDesc"), async () => {
        exportingFile.value = file.name;
        try {
          const verifyToken = getSecretAccessToken();
          const res: any = await api.DownloadDbBackupFile({ dir: activeDir.value, filename: file.name, verifyToken });
          const data = res?.data ?? res;
          const blob = data instanceof Blob ? data : new Blob([data]);
          if (blob.type && blob.type.includes("application/json")) {
            const text = await blob.text();
            let message = t("certd.sys.settings.dbBackup.exportFailed");
            try {
              const parsed = JSON.parse(text);
              message = parsed?.message || message;
            } catch (e) {
              message = text || message;
            }
            throw new Error(message);
          }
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
      });
    },
  });
}

const backupModalOpen = ref(false);
const backupInfoLoading = ref(false);
const backupInfo = ref<api.DbBackupInfo | null>(null);
const backupRunning = ref(false);
const backupForm = reactive({
  filePrefix: "Certd_db_backup",
  withUpload: true,
  backupPassword: "",
  backupKey: "",
  pgDumpPath: "",
});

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

const backupDbTypeLabel = computed(() => formatDbType(backupInfo.value?.dbType));

const pgDumpStatusLabel = computed(() => {
  const info = backupInfo.value;
  if (!info || info.dbType !== "postgres") {
    return "-";
  }
  if (info.pgDumpAvailable) {
    return t("certd.sys.settings.dbBackup.pgDumpDetected");
  }
  return t("certd.sys.settings.dbBackup.pgDumpNotFound");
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

function onBackupModalCancel() {
  backupForm.backupPassword = "";
  backupForm.backupKey = "";
  backupForm.pgDumpPath = "";
}

async function openBackupDialog() {
  backupModalOpen.value = true;
  await loadBackupInfo();
}

function getEncryptionModeLabel(mode?: string) {
  return getEncryptionLabel(t, mode);
}

async function executeBackup(allowPlaintext: boolean) {
  backupRunning.value = true;
  try {
    const options: api.DbBackupRunOptions = {
      dir: activeDir.value,
      filePrefix: backupForm.filePrefix,
      withUpload: backupForm.withUpload,
      backupPassword: backupForm.backupPassword || undefined,
      backupKey: backupForm.backupKey || undefined,
      allowPlaintext,
    };
    if (backupInfo.value?.pgDumpPathRequired) {
      options.pgDumpPath = backupForm.pgDumpPath.trim() || undefined;
    }
    const res = await api.RunDbBackup(options);
    if (res.encryptionDowngraded) {
      notification.warning({
        message: t("certd.sys.settings.dbBackup.backupDowngradedWithMode", {
          filename: res.filename,
          mode: getEncryptionModeLabel(res.encryption),
          reason: res.encryptionFallbackReason || "-",
        }),
        duration: 10,
      });
    } else {
      notification.success({
        message: t("certd.sys.settings.dbBackup.backupSuccessWithMode", {
          filename: res.filename,
          mode: getEncryptionModeLabel(res.encryption),
        }),
        duration: 6,
      });
    }
    backupModalOpen.value = false;
    backupForm.backupPassword = "";
    await loadFiles();
  } catch (e: any) {
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.backupFailed") });
  } finally {
    backupRunning.value = false;
  }
}

async function submitBackup() {
  if (backupInfo.value?.pgDumpPathRequired && !backupForm.pgDumpPath.trim()) {
    notification.warning({ message: t("certd.sys.settings.dbBackup.pgDumpNotFound") });
    return;
  }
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

const scheduleModalOpen = ref(false);
const scheduleLoading = ref(false);
const scheduleSaving = ref(false);
const scheduleInfo = ref<api.DbBackupSchedule | null>(null);
const scheduleForm = reactive({
  cron: "",
  filePrefix: "Certd_db_backup",
  withUpload: true,
  backupPassword: "",
  clearBackupPassword: false,
  backupKey: "",
  pgDumpPath: "",
  retainDays: 0,
  maxBackupCount: 0,
});

async function openScheduleDialog() {
  scheduleModalOpen.value = true;
  scheduleLoading.value = true;
  scheduleForm.backupPassword = "";
  scheduleForm.clearBackupPassword = false;
  try {
    await loadBackupInfo();
    const res = await api.GetDbBackupSchedule();
    scheduleInfo.value = res;
    scheduleForm.cron = res.cron || "";
    scheduleForm.filePrefix = res.filePrefix || "Certd_db_backup";
    scheduleForm.withUpload = res.withUpload !== false;
    scheduleForm.backupKey = res.backupKey || "";
    scheduleForm.pgDumpPath = res.pgDumpPath || "";
    scheduleForm.retainDays = Number(res.retainDays || 0);
    scheduleForm.maxBackupCount = Number(res.maxBackupCount || 0);
  } catch (e: any) {
    notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.scheduleLoadFailed") });
  } finally {
    scheduleLoading.value = false;
  }
}

function onScheduleModalCancel() {
  scheduleForm.backupPassword = "";
  scheduleForm.clearBackupPassword = false;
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
        const res = await api.SaveDbBackupSchedule({
          cron: scheduleForm.cron || "",
          filePrefix: scheduleForm.filePrefix,
          withUpload: scheduleForm.withUpload,
          backupPassword: scheduleForm.backupPassword || undefined,
          clearBackupPassword: scheduleForm.clearBackupPassword,
          backupKey: scheduleForm.backupKey.trim(),
          pgDumpPath: scheduleForm.pgDumpPath.trim(),
          retainDays: Number(scheduleForm.retainDays || 0),
          maxBackupCount: Number(scheduleForm.maxBackupCount || 0),
          verifyToken,
        });
        scheduleInfo.value = res;
        scheduleModalOpen.value = false;
        scheduleForm.backupPassword = "";
        scheduleForm.clearBackupPassword = false;
        notification.success({ message: t("certd.sys.settings.dbBackup.scheduleSaveSuccess") });
      } catch (e: any) {
        notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.scheduleSaveFailed") });
      }
    });
  } finally {
    scheduleSaving.value = false;
  }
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
const acceptInstanceMismatchRisk = ref(false);
const trustKeyRemark = ref("");
const trustKeyAdding = ref(false);
const trustCountdown = ref(0);
let trustCountdownTimer: ReturnType<typeof setInterval> | null = null;

const manifest = computed(() => restorePreview.value?.manifest || null);
const instanceCheck = computed(() => restorePreview.value?.instanceCheck || null);
const signatureBlockedStatus = computed(() => {
  const status = restorePreview.value?.signature?.status;
  if (status === "invalid" || status === "unsigned") {
    return status;
  }
  return null;
});
const signatureBlocked = computed(() => signatureBlockedStatus.value != null);
const untrustedSignature = computed(() => {
  const signature = restorePreview.value?.signature;
  if (signature && signature.status === "untrusted") {
    return signature;
  }
  return null;
});

const restoreFileEncryption = computed(() => {
  if (restoreNeedEncryption.value) {
    return restoreNeedEncryption.value;
  }
  return restoreFile.value?.encryption || "unknown";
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

const databaseTypeLabel = computed(() => formatDbType(manifest.value?.database_type));

const backupSourceLabel = computed(() => {
  const source = manifest.value?.backup_source;
  if (!source) {
    return "-";
  }
  return getBackupSourceLabel(t, source);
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
  return getEncryptionColor(encryption);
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
  acceptInstanceMismatchRisk.value = false;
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
    acceptInstanceMismatchRisk.value = false;
    if (res.signature?.status === "untrusted") {
      startTrustCountdown(5);
    } else {
      clearTrustCountdown();
    }
    if (res.signatureSource && restoreFile.value) {
      const targetName = restoreFile.value.name;
      restoreFile.value.source = res.signatureSource;
      const target = files.value.find(item => item.name === targetName);
      if (target) {
        target.source = res.signatureSource;
      }
      crudExpose.doRefresh();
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
        acceptInstanceMismatchRisk: acceptInstanceMismatchRisk.value === true,
        verifyToken,
      });
      const hasInstanceRisk = res?.instanceCheck?.requiresConfirmation === true || res?.preRestoreBackupRecoverable === false;
      closeRestoreModal();
      if (hasInstanceRisk) {
        Modal.warning({
          title: t("certd.sys.settings.dbBackup.restoreRestartTitle"),
          width: 640,
          okText: t("certd.sys.settings.dbBackup.restoreRestartConfirm"),
          content: () => (
            <div class="sys-settings-db-backup">
              <a-alert type="warning" show-icon message={res?.message || t("certd.sys.settings.dbBackup.restoreSuccess")} description={t("certd.sys.settings.dbBackup.restoreRestartTip")} />
            </div>
          ),
        });
      } else {
        notification.success({
          message: res?.message || t("certd.sys.settings.dbBackup.restoreSuccess"),
          duration: 10,
        });
      }
    } catch (e: any) {
      notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.restoreFailed") });
    } finally {
      restoreRunning.value = false;
    }
  };
  const stepUpDesc = instanceCheck.value?.requiresConfirmation ? t("certd.sys.settings.dbBackup.restoreStepUpMismatchDesc") : t("certd.sys.settings.dbBackup.restoreStepUpDesc");
  await openStepUp(t("certd.sys.settings.dbBackup.restoreStepUpTitle"), stepUpDesc, doRestore);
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
  encryption: api.DbBackupSigningKeyInfo[];
}>({
  local: null,
  imported: [],
  encryption: [],
});

const otherPublicKeys = computed(() => {
  const imported = signingKeys.imported.map(item => ({
    ...item,
    usage: item.usage || "signature",
  }));
  return [...imported, ...signingKeys.encryption];
});

function applySigningKeysResult(res: api.DbBackupSigningKeysResult) {
  signingKeys.local = res?.local || null;
  signingKeys.imported = res?.imported || [];
  signingKeys.encryption = res?.encryption || [];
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

function renderSigningKeyDeleteContent(item: api.DbBackupSigningKeyInfo) {
  const isEncryption = item.usage === "encryption";
  const desc = isEncryption ? t("certd.sys.settings.dbBackup.encryptionKeyDeleteContent") : t("certd.sys.settings.dbBackup.signingKeyDeleteContent");
  return (
    <div class="sys-settings-db-backup db-backup-confirm-modal">
      <Alert type="warning" showIcon message={desc} class="db-backup-confirm-alert" />
      <Descriptions class="db-backup-descriptions" bordered column={1} size="small">
        <Descriptions.Item label={t("certd.sys.settings.dbBackup.keyId")}>
          <span class="path-value">{item.keyId}</span>
        </Descriptions.Item>
        <Descriptions.Item label={t("certd.sys.settings.dbBackup.signer")}>{item.signer}</Descriptions.Item>
        <Descriptions.Item label={t("certd.sys.settings.dbBackup.remark")}>{item.remark || t("certd.sys.settings.dbBackup.noRemark")}</Descriptions.Item>
      </Descriptions>
    </div>
  );
}

function onDeleteTrustedKey(item: api.DbBackupSigningKeyInfo) {
  const titleKey = item.usage === "encryption" ? "certd.sys.settings.dbBackup.encryptionKeyDeleteTitle" : "certd.sys.settings.dbBackup.signingKeyDeleteTitle";
  Modal.confirm({
    title: t(titleKey),
    width: 520,
    content: renderSigningKeyDeleteContent(item),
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
          notification.error({ message: e?.message || t("certd.sys.settings.dbBackup.signingKeyDeleteFailed") });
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
  .db-backup-page {
    display: flex;
    flex-direction: column;
    min-height: 0;
  }

  .db-backup-dir-panel {
    flex: none;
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
    flex: none;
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
    max-width: 760px;
    color: #7b8794;
    font-size: 12px;
    line-height: 18px;
  }

  .db-backup-crud-wrap {
    display: flex;
    min-height: 0;
    flex: 1;
    height: calc(100vh - 360px);
    min-height: 420px;
    flex-direction: column;
    padding: 4px 12px 8px;
    border: 1px solid #e5eaf1;
    border-radius: 10px;
    overflow: hidden;
    background: #ffffff;
    box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
  }

  .db-backup-crud-wrap .fs-crud-container {
    width: 100%;
    height: 100%;
    min-height: 0;
    flex: 1;
    padding: 0;
  }

  .db-backup-crud-wrap .fs-container {
    padding: 0;
  }

  .db-backup-crud-wrap .fs-container .box .inner .body {
    overflow-x: auto;
  }

  .db-backup-crud-wrap .fs-search-layout-default .fs-search-columns {
    flex-wrap: nowrap;
    align-items: center;
    gap: 8px;
  }

  .db-backup-crud-wrap .fs-search-layout-default .fs-search-columns .fs-search-col.fs-search-slot {
    display: none !important;
  }

  .db-backup-crud-wrap .fs-search-layout-default .fs-search-columns .fs-search-col {
    min-width: 0;
    flex: 1 1 0 !important;
    width: auto !important;
    max-width: none !important;
    margin: 0;
  }

  .db-backup-crud-wrap .fs-search-layout-default .fs-search-columns .fs-search-col.fs-search-buttons-group {
    flex: 0 0 auto !important;
    padding-left: 0;
  }

  .db-backup-crud-wrap .fs-search-layout-default .fs-search-columns .fs-search-col > * {
    margin: 0;
  }

  .db-backup-crud-wrap .fs-search-layout-default .fs-search-columns .fs-search-col .ant-form-item {
    margin: 0;
  }

  .db-backup-crud-wrap .fs-search-layout-default .fs-search-columns .fs-search-col .ant-form-item-row {
    flex-wrap: nowrap;
  }

  .db-backup-crud-wrap .fs-search-layout-default .fs-search-columns .fs-search-col .ant-form-item-label {
    flex: none !important;
    padding-right: 4px;
  }

  .db-backup-crud-wrap .fs-search-layout-default .fs-search-columns .fs-search-col .ant-form-item-label > label {
    font-size: 13px;
  }

  .db-backup-crud-wrap .fs-search-layout-default .fs-search-columns .fs-search-col .ant-form-item-control,
  .db-backup-crud-wrap .fs-search-layout-default .fs-search-columns .fs-search-col .ant-form-item-control-wrapper {
    flex: 1 1 0 !important;
    width: auto !important;
    max-width: none !important;
    min-width: 0;
  }

  .db-backup-crud-wrap .fs-search-layout-default .fs-search-columns .fs-search-col .ant-select,
  .db-backup-crud-wrap .fs-search-layout-default .fs-search-columns .fs-search-col .ant-input,
  .db-backup-crud-wrap .fs-search-layout-default .fs-search-columns .fs-search-col .ant-input-affix-wrapper {
    width: 100% !important;
  }

  .db-backup-crud-wrap .ant-table-wrapper,
  .db-backup-crud-wrap .ant-table,
  .db-backup-crud-wrap .ant-table-container {
    max-width: 100%;
  }

  .db-backup-crud-wrap .ant-table table {
    width: 100%;
    table-layout: fixed;
  }

  .db-backup-crud-wrap .ant-table-cell {
    padding: 10px 8px !important;
    font-size: 13px;
  }

  .db-backup-crud-wrap .fs-row-handle {
    flex-wrap: nowrap;
    justify-content: flex-start;
  }

  .db-backup-crud-wrap .fs-row-handle > *:last-child {
    margin-right: 0;
  }

  .db-backup-file-cell {
    display: flex;
    min-width: 0;
    align-items: center;
    gap: 8px;
  }

  .db-backup-file-title {
    min-width: 0;
    overflow: hidden;
    font-family: monospace;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .db-backup-modified-tag {
    flex: none;
    margin: 0;
  }

  .db-backup-confirm-alert {
    margin-bottom: 12px;
  }

  .db-backup-basic-info,
  .db-backup-credential-panel,
  .db-backup-panel {
    padding: 14px 16px;
    border: 1px solid #e5eaf1;
    border-radius: 10px;
    background: #ffffff;
    box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
  }

  .db-backup-panel + .db-backup-panel {
    margin-top: 14px;
  }

  .db-backup-panel-head {
    margin-bottom: 12px;
  }

  .db-backup-panel-title {
    color: #1f2937;
    font-weight: 600;
  }

  .db-backup-panel-desc {
    margin-top: 4px;
    color: #7b8794;
    font-size: 12px;
    line-height: 18px;
  }

  .db-backup-basic-info {
    margin-bottom: 14px;
  }

  .db-backup-basic-info .db-backup-panel-title {
    margin-bottom: 10px;
  }

  .db-backup-credential-panel {
    padding-top: 16px;
  }

  .db-backup-credential-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 4px;
  }

  .db-backup-pem-input {
    font-family: monospace;
    font-size: 12px;
    line-height: 18px;
  }

  .db-backup-manual-info {
    margin-bottom: 16px;
  }

  .db-backup-descriptions {
    width: 100%;
  }

  .db-backup-signing-content {
    .db-backup-signing-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 12px;
    }

    .db-backup-trusted-key-list {
      display: flex;
      flex-direction: column;
      gap: 10px;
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
      overflow: hidden;
      color: #1f2937;
      font-family: monospace;
      font-size: 12px;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .trusted-key-tag {
      margin-right: 6px;
    }

    .trusted-key-signer {
      margin-top: 4px;
      color: rgba(0, 0, 0, 0.55);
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
  }

  .db-backup-restore-content {
    .db-backup-restore-loading {
      padding: 24px 0;
      text-align: center;
      color: rgba(0, 0, 0, 0.45);
    }

    .db-backup-untrusted-panel {
      margin-bottom: 16px;
      padding: 14px 16px;
      border: 1px solid #ffe58f;
      border-radius: 10px;
      background: #fffbe6;
    }

    .db-backup-untrusted-panel .db-backup-panel-title {
      margin-bottom: 10px;
    }

    .db-backup-untrusted-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 10px;
      margin-top: 12px;
    }

    .trust-countdown {
      color: #d48806;
      font-size: 12px;
    }

    .db-backup-preview-header {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 12px;
    }

    .db-backup-section-title {
      margin: 16px 0 8px;
      color: #1f2937;
      font-weight: 600;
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

    .db-backup-instance-risk-confirm {
      margin-top: 14px;
      padding: 10px 12px;
      border: 1px solid #ffccc7;
      border-radius: 8px;
      background: #fff2f0;
    }

    .db-backup-restore-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 16px;
    }
  }

  .file-name {
    word-break: break-all;
    font-family: monospace;
  }
}

@media (max-width: 720px) {
  .sys-settings-db-backup {
    .db-backup-dir-box {
      flex-wrap: wrap;
      min-width: 0;
    }

    .db-backup-dir-input {
      max-width: none;
      flex: 1;
      min-width: 180px;
    }

    .db-backup-crud-wrap {
      height: calc(100vh - 420px);
      min-height: 360px;
    }
  }
}

.dark .sys-settings-db-backup {
  .db-backup-dir-panel,
  .db-backup-crud-wrap,
  .db-backup-basic-info,
  .db-backup-credential-panel,
  .db-backup-panel {
    border-color: rgba(148, 163, 184, 0.24);
    background: linear-gradient(180deg, rgba(31, 41, 55, 0.96) 0%, rgba(24, 32, 45, 0.96) 100%);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
  }

  .db-backup-resolved-path {
    color: rgba(255, 255, 255, 0.65);
  }

  .db-backup-list-title,
  .db-backup-panel-title,
  .db-backup-section-title,
  .db-backup-file-title,
  .trusted-key-id {
    color: rgba(255, 255, 255, 0.88);
  }

  .db-backup-list-tip,
  .db-backup-panel-desc,
  .trusted-key-signer {
    color: rgba(255, 255, 255, 0.45);
  }

  .db-backup-untrusted-panel {
    border-color: rgba(250, 173, 20, 0.35);
    background: rgba(250, 173, 20, 0.12);
  }

  .trust-countdown {
    color: #ffd591;
  }

  .db-backup-upload-option {
    border-color: rgba(148, 163, 184, 0.24);
    background: rgba(31, 41, 55, 0.72);
  }

  .db-backup-trusted-key-item {
    border-color: rgba(148, 163, 184, 0.24);
    background: rgba(31, 41, 55, 0.72);
  }

  .trusted-key-no-remark {
    color: rgba(255, 255, 255, 0.28);
  }
}
</style>
