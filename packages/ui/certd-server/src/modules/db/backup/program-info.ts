import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let cachedCertdVersion: string | undefined;

export function getCertdVersion() {
  if (cachedCertdVersion !== undefined) {
    return cachedCertdVersion;
  }
  try {
    cachedCertdVersion = String(require("../../../../package.json").version || "unknown");
  } catch (e) {
    cachedCertdVersion = "unknown";
  }
  return cachedCertdVersion;
}
