const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function validateSegment(segment: string, name: string) {
  if (!segment || segment === "." || segment === "..") {
    throw new Error(`不安全的ZIP条目路径：${name}`);
  }
  if (/[\x00-\x1f\x7f]/.test(segment)) {
    throw new Error(`不安全的ZIP条目路径：包含控制字符（${name}）`);
  }
  if (segment.includes(":")) {
    throw new Error(`不安全的ZIP条目路径：包含冒号（${name}）`);
  }
  if (/[. ]$/.test(segment)) {
    throw new Error(`不安全的ZIP条目路径：末尾不能为点或空格（${name}）`);
  }
  if (WINDOWS_RESERVED_NAME.test(segment)) {
    throw new Error(`不安全的ZIP条目路径：包含Windows保留名称（${name}）`);
  }
}

export function normalizeZipEntryName(name: string, opts: { allowDirectory?: boolean } = {}): string {
  if (typeof name !== "string" || name.length === 0) {
    throw new Error("ZIP条目名称不能为空");
  }
  if (name.includes("\0")) {
    throw new Error(`不安全的ZIP条目路径：包含NUL字符（${name}）`);
  }
  if (name.includes("\\")) {
    throw new Error(`不安全的ZIP条目路径：包含反斜杠（${name}）`);
  }
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) {
    throw new Error(`不安全的ZIP条目路径：不允许绝对路径或盘符路径（${name}）`);
  }
  let isDirectory = false;
  let normalizedInput = name;
  if (opts.allowDirectory && name.endsWith("/")) {
    isDirectory = true;
    normalizedInput = name.slice(0, -1);
  }
  if (!normalizedInput) {
    throw new Error(`不安全的ZIP条目路径：${name}`);
  }
  const segments = normalizedInput.split("/").map(segment => segment.normalize("NFC"));
  for (const segment of segments) {
    validateSegment(segment, name);
  }
  const normalized = segments.join("/");
  if (normalized !== name && !(isDirectory && `${normalized}/` === name)) {
    throw new Error(`ZIP条目路径未规范化：${name}`);
  }
  return isDirectory ? `${normalized}/` : normalized;
}
