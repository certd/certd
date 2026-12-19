// @ts-nocheck
import { CancelError } from "./error.js";

export function wait(ms: number, signal?: AbortSignal): Promise<void> {
    if (!signal) {
        return new Promise((resolve) => {
            setTimeout(resolve, ms);
        });
    }
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(new CancelError("用户取消"));
            return;
        }
        let timer = null;
        const onAbort = () => {
            clearTimeout(timer);
            reject(new CancelError("用户取消"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
    });
}
