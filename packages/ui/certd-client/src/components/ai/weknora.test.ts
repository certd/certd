import { afterEach, expect, it, vi } from "vitest";
import { createWeKnoraAssistant, embedUrl } from "./weknora";

afterEach(() => vi.useRealTimers());

it("sends one queued question only after a verified iframe handshake", async () => {
  const frame = { postMessage: vi.fn() };
  const assistant = createWeKnoraAssistant(() => frame);
  const sent = assistant.ask("502 Bad Gateway");
  const ready = { source: "weknora-embed", type: "ready", channel_id: embedUrl.split("/").pop() };
  const origin = new URL(embedUrl).origin;

  const fromFrame = { origin, source: frame as unknown as Window, data: ready } as MessageEvent;
  assistant.onMessage({ ...fromFrame, origin: "https://other.example" });
  assistant.onMessage({ ...fromFrame, source: null });
  expect(frame.postMessage).not.toHaveBeenCalled();

  assistant.onMessage(fromFrame);
  await sent;
  expect(frame.postMessage).toHaveBeenCalledTimes(1);
  expect(frame.postMessage).toHaveBeenCalledWith({ source: "weknora-host", type: "open_with_query", payload: { query: "502 Bad Gateway" } }, origin);

  assistant.reset();
  const nextAnalysis = assistant.ask("second analysis");
  expect(frame.postMessage).toHaveBeenCalledTimes(1);
  assistant.onMessage(fromFrame);
  await nextAnalysis;
  expect(frame.postMessage).toHaveBeenCalledTimes(2);
  expect(frame.postMessage).toHaveBeenLastCalledWith({ source: "weknora-host", type: "open_with_query", payload: { query: "second analysis" } }, origin);
});

it("reports a timeout when the chat is not ready", async () => {
  vi.useFakeTimers();
  const assistant = createWeKnoraAssistant(() => null);
  const rejected = expect(assistant.ask("任务日志")).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(15000);
  await rejected;
});
