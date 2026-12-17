<script setup lang="ts">
import { useI18n } from "/@/locales";
import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { createWeKnoraAssistant, embedUrl } from "./weknora";

defineOptions({ name: "WeKnoraChat" });

const { t } = useI18n();
const opened = ref(false);
const mountedFrame = ref(false);
const analysisRun = ref(0);
const chat = ref<HTMLElement>();
const failed = ref(false);
const frame = ref<HTMLIFrameElement>();
const launcher = ref<HTMLButtonElement>();
const closeButton = ref<HTMLButtonElement>();
const assistant = createWeKnoraAssistant(() => frame.value?.contentWindow ?? null);

function closeOnOutsideClick(event: MouseEvent) {
  if (opened.value && chat.value && !event.composedPath().includes(chat.value)) {
    closeChat(false);
  }
}

onMounted(() => {
  window.addEventListener("message", assistant.onMessage);
  document.addEventListener("click", closeOnOutsideClick, true);
});
onBeforeUnmount(() => {
  window.removeEventListener("message", assistant.onMessage);
  document.removeEventListener("click", closeOnOutsideClick, true);
  assistant.clearPending();
});

function closeChat(restoreFocus = true) {
  opened.value = false;
  assistant.clearPending();
  if (restoreFocus) {
    launcher.value?.focus();
  }
}

async function openChat({ q }: { q?: string } = {}) {
  const wasOpen = opened.value;
  opened.value = true;
  mountedFrame.value = true;
  failed.value = false;
  if (q?.trim()) {
    assistant.reset();
    analysisRun.value++;
    try {
      const request = assistant.ask(q);
      await nextTick();
      if (!wasOpen && opened.value) {
        closeButton.value?.focus();
      }
      await request;
    } catch {
      failed.value = true;
    }
    return;
  }
  await nextTick();
  if (!wasOpen && opened.value) {
    closeButton.value?.focus();
  }
}

defineExpose({ openChat });
</script>

<template>
  <Teleport to="body">
    <div ref="chat" class="weknora-chat" @keydown.esc.stop="closeChat()">
      <section v-show="opened" id="weknora-chat-panel" class="weknora-chat-panel" role="region" :aria-label="t('certd.pipeline.editor.aiAssistant')">
        <button ref="closeButton" class="weknora-chat-close" type="button" :aria-label="t('certd.pipeline.editor.close')" @click="closeChat()">
          <fs-icon icon="mingcute:close-line" aria-hidden="true" />
        </button>
        <p v-if="failed" class="weknora-chat-error" role="alert">{{ t("certd.pipeline.editor.aiAssistantTimeout") }}</p>
        <iframe
          v-if="mountedFrame"
          :key="analysisRun"
          ref="frame"
          class="weknora-chat-frame"
          :src="embedUrl + '?certd_panel=1' + (analysisRun ? '&certd_new_session=' + analysisRun : '')"
          :title="t('certd.pipeline.editor.aiAssistant')"
          allow="clipboard-write"
          sandbox="allow-scripts allow-forms allow-modals allow-same-origin"
        />
      </section>
      <button
        ref="launcher"
        class="weknora-chat-launcher"
        type="button"
        :aria-label="t('certd.pipeline.editor.aiAssistant')"
        :aria-expanded="opened"
        aria-controls="weknora-chat-panel"
        @click="opened ? closeChat() : openChat()"
      >
        <fs-icon class="weknora-chat-robot" icon="mingcute:robot-line" aria-hidden="true" />
      </button>
    </div>
  </Teleport>
</template>

<style lang="less">
.weknora-chat {
  position: fixed;
  z-index: 10000;
  right: 24px;
  bottom: 24px;

  .weknora-chat-launcher,
  .weknora-chat-close {
    display: grid;
    place-items: center;
    border: 0;
    cursor: pointer;
  }

  .weknora-chat-launcher {
    width: 50px;
    height: 50px;
    border-radius: 50%;
    background: #117ed1;
    color: white;
    box-shadow: 0 4px 16px rgb(0 0 0 / 18%);
  }

  .weknora-chat-launcher .weknora-chat-robot,
  .weknora-chat-launcher .weknora-chat-robot svg {
    width: 36px;
    height: 36px;
    font-size: 36px;
  }

  .weknora-chat-panel {
    position: absolute;
    right: 0;
    bottom: 76px;
    display: flex;
    flex-direction: column;
    width: min(640px, calc(100vw - 48px));
    height: min(760px, calc(100dvh - 124px));
    overflow: hidden;
    border-radius: 12px;
    background: white;
    box-shadow: 0 8px 32px rgb(0 0 0 / 20%);
  }

  .weknora-chat-close {
    position: absolute;
    z-index: 1;
    top: 8px;
    right: 8px;
    width: 44px;
    height: 44px;
    background: transparent;
    color: #334155;
    font-size: 19px;
  }

  .weknora-chat-error {
    margin: 0;
    padding: 8px 60px 8px 12px;
    color: #991b1b;
  }

  .weknora-chat-frame {
    flex: 1;
    min-height: 0;
    width: 100%;
    border: 0;
  }
}
</style>
