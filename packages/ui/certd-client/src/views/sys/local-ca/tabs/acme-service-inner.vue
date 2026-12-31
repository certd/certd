<template>
  <div class="local-ca-acme-service-inner">
    <div class="acme-service-section">
      <div class="acme-service-section__title">{{ t("certd.localCa.acmeConnectTitle") }}</div>
      <LocalCaAcmeConnection :ca="ca" />
    </div>
    <div class="acme-service-section">
      <div class="acme-service-section__title">{{ t("certd.localCa.acmeAccessTitle") }}</div>
      <LocalCaAcmeAccess :key="'access-' + caId" :ca-id="caId" :run-step-up="action => openStepUp(t('certd.localCa.acmeAccessStepUpTitle'), t('certd.localCa.acmeAccessStepUpDesc'), action)" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from "/src/locales";
import LocalCaAcmeConnection from "../components/acme-connection.vue";
import LocalCaAcmeAccess from "../acme-access.vue";
import { useStepUp } from "/@/use/use-step-up";

defineOptions({ name: "LocalCaAcmeServiceInner" });

defineProps<{ caId: number; ca?: any }>();
const { t } = useI18n();
const { openStepUp } = useStepUp();
</script>

<style lang="less">
.local-ca-acme-service-inner {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;

  .acme-service-section {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-bottom: 16px;

    & + .acme-service-section {
      border-top: 1px solid var(--border-color-split, #f0f0f0);
      padding-top: 16px;
    }
  }

  .acme-service-section__title {
    font-size: 14px;
    font-weight: 600;
  }
}
</style>
