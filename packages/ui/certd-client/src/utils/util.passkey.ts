/** 浏览器/用户取消 WebAuthn 操作时统一识别，避免当作真实错误提示。 */
export function isPasskeyCancelledError(e: any) {
  const name = e?.name || "";
  const message = String(e?.message || "");
  return name === "NotAllowedError" || name === "AbortError" || /timed out or was not allowed|cancelled|canceled/i.test(message);
}

export function base64UrlToUint8Array(value: string) {
  const base64 = String(value || "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  return Uint8Array.from(atob(base64), c => c.charCodeAt(0));
}

export function bufferToBase64Url(value: ArrayBuffer | Uint8Array) {
  const bytes = new Uint8Array(value);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * 认证结果必须显式转成 JSON 再提交：PublicKeyCredential 的属性在原型上，
 * 旧浏览器直接 JSON.stringify 会得到空对象。新浏览器优先使用标准 toJSON()。
 */
/** 服务端注册选项只转换Base64URL字段，其余策略原样交给浏览器。 */
export function buildPasskeyRegistrationPublicKey(options: any) {
  return {
    ...options,
    challenge: base64UrlToUint8Array(options.challenge),
    user: {
      ...options.user,
      id: base64UrlToUint8Array(options.user.id),
    },
    excludeCredentials: (options.excludeCredentials || []).map((item: any) => ({
      ...item,
      id: base64UrlToUint8Array(item.id),
    })),
  };
}

/** 认证选项保持服务端的userVerification等策略，仅转换凭证ID。 */
export function buildPasskeyAuthenticationPublicKey(options: any) {
  const publicKey: any = {
    challenge: base64UrlToUint8Array(options.challenge),
    rpId: options.rpId,
    allowCredentials: (options.allowCredentials || []).map((item: any) => ({
      ...item,
      id: base64UrlToUint8Array(item.id),
    })),
    timeout: options.timeout || 60000,
  };
  if (options.userVerification) {
    publicKey.userVerification = options.userVerification;
  }
  if (options.extensions) {
    publicKey.extensions = options.extensions;
  }
  return publicKey;
}

export function serializePasskeyAuthenticationCredential(credential: any) {
  if (!credential) {
    return credential;
  }
  if (typeof credential.toJSON === "function") {
    return credential.toJSON();
  }
  const response = credential.response || {};
  const result: any = {
    id: credential.id,
    rawId: credential.id,
    type: credential.type,
    response: {
      clientDataJSON: bufferToBase64Url(response.clientDataJSON),
      authenticatorData: bufferToBase64Url(response.authenticatorData),
      signature: bufferToBase64Url(response.signature),
    },
  };
  if (response.userHandle) {
    result.response.userHandle = bufferToBase64Url(response.userHandle);
  }
  if (credential.authenticatorAttachment) {
    result.authenticatorAttachment = credential.authenticatorAttachment;
  }
  if (typeof credential.getClientExtensionResults === "function") {
    result.clientExtensionResults = credential.getClientExtensionResults();
  }
  return result;
}

type PasskeyAuthenticationOptions = Omit<PublicKeyCredentialRequestOptions, "challenge" | "allowCredentials"> & {
  challenge: string;
  allowCredentials?: (Omit<PublicKeyCredentialDescriptor, "id"> & { id: string })[];
};

export async function requestPasskeyAuthentication(options: PasskeyAuthenticationOptions, signal?: AbortSignal) {
  const publicKey = buildPasskeyAuthenticationPublicKey(options);
  const credential = await navigator.credentials.get({ publicKey, signal });
  if (!credential) {
    return null;
  }
  return {
    credential: serializePasskeyAuthenticationCredential(credential),
    challenge: options.challenge,
  };
}
