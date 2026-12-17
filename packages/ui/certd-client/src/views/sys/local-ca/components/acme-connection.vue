<template>
  <div class="local-ca-acme-connection">
    <a-alert type="info" show-icon :message="t('certd.localCa.acmeConnectHint')" class="mb-3" />
    <a-descriptions bordered :column="1" size="small">
      <a-descriptions-item :label="t('certd.localCa.acmeDirectory')">
        <fs-copyable :model-value="acmeDirectoryUrl">{{ acmeDirectoryUrl }}</fs-copyable>
      </a-descriptions-item>
    </a-descriptions>
    <a-button class="acme-connection-help" size="small" @click="helpVisible = true">{{ t("certd.localCa.acmeAccess") }}</a-button>

    <a-modal v-model:open="helpVisible" :title="t('certd.localCa.acmeConnectTitle')" width="860px" :z-index="1300">
      <a-alert type="info" show-icon :message="t('certd.localCa.acmeConnectHint')" class="mb-3" />
      <a-descriptions bordered :column="1" size="small">
        <a-descriptions-item :label="t('certd.localCa.acmeDirectory')">
          <fs-copyable :model-value="acmeDirectoryUrl">{{ acmeDirectoryUrl }}</fs-copyable>
        </a-descriptions-item>
      </a-descriptions>
      <a-tabs class="mt-3">
        <a-tab-pane key="client" :tab="t('certd.localCa.acmeClientTab')">
          <div class="acme-help-text" v-html="t('certd.localCa.acmeClientHelp')"></div>
          <pre class="acme-code">{{ certbotExample }}</pre>
          <pre class="acme-code">{{ acmeShExample }}</pre>
        </a-tab-pane>
        <a-tab-pane key="certd" :tab="t('certd.localCa.acmeCertdTab')">
          <div class="acme-help-text" v-html="t('certd.localCa.acmeCertdHelp')"></div>
        </a-tab-pane>
      </a-tabs>
      <template #footer>
        <a-button type="primary" @click="helpVisible = false">{{ t("certd.common.close") }}</a-button>
      </template>
    </a-modal>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "/src/locales";

defineOptions({ name: "LocalCaAcmeConnection" });

const props = defineProps<{ ca?: any }>();
const { t } = useI18n();
const helpVisible = ref(false);
const baseUrl = computed(() => props.ca?.effectiveBaseUrl || props.ca?.baseUrl || window.location.origin);
const acmeDirectoryUrl = computed(() => (props.ca?.id ? `${baseUrl.value}/api/acme/${props.ca.id}/directory` : ""));
const certbotExample = computed(() => `certbot certonly --server ${acmeDirectoryUrl.value} --eab-kid <EAB_KID> --eab-hmac-key <EAB_HMAC> --standalone -d your.example.com`);
const acmeShExample = computed(() => `acme.sh --server ${acmeDirectoryUrl.value} --eab-kid <EAB_KID> --eab-hmac-key <EAB_HMAC> --issue -d your.example.com --webroot /var/www/html`);
</script>

<style lang="less">
.local-ca-acme-connection {
  .acme-connection-help {
    margin-top: 8px;
  }
}
</style>
