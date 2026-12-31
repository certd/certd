<template>
  <main class="database-restore-status">
    <a-card :title="t('certd.sys.settings.dbBackup.restoreProgressTitle')">
      <a-space v-if="waiting">
        <a-spin />
        <span role="status">{{ t(databaseRestoring ? "certd.sys.settings.dbBackup.restoreProgressMessage" : "certd.sys.settings.dbBackup.restoreCheckingStatus") }}</span>
      </a-space>
      <template v-else>
        <a-alert v-if="task?.status === 'completed'" type="warning" show-icon :message="t('certd.sys.settings.dbBackup.restoreSuccessTitle')" :description="task.message" />
        <a-alert v-else-if="task?.status === 'failed'" type="error" show-icon :message="t('certd.sys.settings.dbBackup.restoreFailed')" :description="task.error" />
        <a-alert v-else-if="taskId" type="warning" show-icon :message="t('certd.sys.settings.dbBackup.restoreSubmittedResultUnavailable')" />
        <a-alert v-else type="info" show-icon :message="t('certd.sys.settings.dbBackup.restoreResultUnavailable')" />
        <a-button class="continue-button" type="primary" @click="leave">{{ t("certd.common.close") }}</a-button>
      </template>
    </a-card>
  </main>
</template>

<script setup lang="tsx">
import { onMounted, onUnmounted, ref } from "vue";
import { useRouter } from "vue-router";
import { useI18n } from "/@/locales";
import { databaseRestoring, refreshDatabaseRestoreStatus, RESTORE_TASK_STORAGE_KEY } from "/@/router/restore-status";
import { GetDbRestoreTask, type DbBackupRestoreTask } from "./api";

const router = useRouter();
const { t } = useI18n();
const taskId = sessionStorage.getItem(RESTORE_TASK_STORAGE_KEY);
const waiting = ref(true);
const task = ref<DbBackupRestoreTask | null>(null);
let stopped = false;
let timer: ReturnType<typeof setTimeout> | undefined;

async function checkStatus() {
  try {
    const running = await refreshDatabaseRestoreStatus();
    if (!running && !stopped) {
      if (taskId) {
        task.value = await GetDbRestoreTask(taskId).catch(() => null);
      }
      if (task.value?.status !== "running") {
        waiting.value = false;
      }
    }
  } catch {
    // 查询暂时失败时继续等待下次状态确认。
  } finally {
    if (!stopped && waiting.value) {
      timer = setTimeout(checkStatus, 2000);
    }
  }
}

async function leave() {
  sessionStorage.removeItem(RESTORE_TASK_STORAGE_KEY);
  await router.replace(taskId ? "/sys/backup" : "/");
}

onMounted(checkStatus);
onUnmounted(() => {
  stopped = true;
  clearTimeout(timer);
});
</script>

<style lang="less">
.database-restore-status {
  display: grid;
  min-height: 100vh;
  place-items: center;
  padding: 24px;

  > .ant-card {
    width: min(100%, 640px);
  }

  .continue-button {
    margin-top: 16px;
  }
}
</style>
