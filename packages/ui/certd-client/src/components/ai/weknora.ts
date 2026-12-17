const origin = "https://weknora.handfree.work";
const channel = "ec13c306-fa7e-40f4-9924-b5aa65d6be14";
const publishToken = "em_XizYb6pA-c2mC9ZJ8faYxha_-QlsC4MptQiKWvFM4Xk";

export const embedUrl = `${origin}/embed/${channel}`;

export function createWeKnoraAssistant(getFrame: () => Pick<Window, "postMessage"> | null) {
  let ready = false;
  let pending: { query: string; resolve: () => void; timer: ReturnType<typeof setTimeout> } | undefined;

  function onMessage(event: MessageEvent) {
    const frame = getFrame();
    const message = event.data;
    if (!frame || event.source !== frame || event.origin !== origin || message?.source !== "weknora-embed" || message.channel_id !== channel) {
      return;
    }

    if (message.type === "bootstrap_request") {
      ready = false;
      frame.postMessage({ source: "weknora-host", type: "provide_token", token: publishToken, channel_id: channel }, origin);
    } else if (message.type === "ready") {
      ready = true;
      if (pending) {
        send(frame, pending.query);
        clearPending();
      }
    }
  }

  function send(frame: Pick<Window, "postMessage">, query: string) {
    frame.postMessage({ source: "weknora-host", type: "open_with_query", payload: { query } }, origin);
  }

  function clearPending() {
    if (pending) {
      clearTimeout(pending.timer);
      pending.resolve();
      pending = undefined;
    }
  }

  function ask(query: string) {
    const frame = getFrame();
    if (ready && frame) {
      send(frame, query);
      return Promise.resolve();
    }

    clearPending();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending = undefined;
        reject(new Error("WeKnora iframe did not become ready"));
      }, 15000);
      pending = { query, resolve, timer };
    });
  }

  function reset() {
    ready = false;
    clearPending();
  }

  return { ask, onMessage, clearPending, reset };
}
