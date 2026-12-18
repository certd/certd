import { describe, expect, it } from "vitest";
import { base64UrlToUint8Array, buildPasskeyAuthenticationPublicKey, buildPasskeyRegistrationPublicKey, serializePasskeyAuthenticationCredential } from "./util.passkey";

function bytesToBase64Url(bytes: Uint8Array) {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

describe("buildPasskeyRegistrationPublicKey", () => {
  it("完整保留服务端策略并只转换Base64URL字段", () => {
    const options = {
      challenge: bytesToBase64Url(new Uint8Array([1, 2, 3])),
      rp: { id: "example.com", name: "Certd" },
      user: { id: bytesToBase64Url(new Uint8Array([4, 5])), name: "alice", displayName: "Alice" },
      pubKeyCredParams: [{ alg: -7, type: "public-key" }],
      timeout: 60000,
      attestation: "none",
      authenticatorSelection: {
        authenticatorAttachment: "cross-platform",
        residentKey: "preferred",
        requireResidentKey: false,
        userVerification: "required",
      },
      excludeCredentials: [
        {
          id: bytesToBase64Url(new Uint8Array([6, 7])),
          type: "public-key",
          transports: ["usb", "nfc"],
        },
      ],
      hints: ["client-device"],
      extensions: { credProps: true },
    };

    const publicKey: any = buildPasskeyRegistrationPublicKey(options);
    expect(Array.from(publicKey.challenge)).toEqual([1, 2, 3]);
    expect(Array.from(publicKey.user.id)).toEqual([4, 5]);
    expect(publicKey.user.name).toBe("alice");
    expect(publicKey.rp).toEqual(options.rp);
    expect(publicKey.pubKeyCredParams).toEqual(options.pubKeyCredParams);
    expect(publicKey.timeout).toBe(60000);
    expect(publicKey.attestation).toBe("none");
    expect(publicKey.authenticatorSelection).toEqual(options.authenticatorSelection);
    expect(publicKey.hints).toEqual(["client-device"]);
    expect(publicKey.extensions).toEqual({ credProps: true });
    expect(Array.from(publicKey.excludeCredentials[0].id)).toEqual([6, 7]);
    expect(publicKey.excludeCredentials[0].transports).toEqual(["usb", "nfc"]);
  });
});

describe("buildPasskeyAuthenticationPublicKey", () => {
  it("保留服务端userVerification并转换allowCredentials", () => {
    const options = {
      challenge: bytesToBase64Url(new Uint8Array([8, 9])),
      rpId: "example.com",
      allowCredentials: [{ id: bytesToBase64Url(new Uint8Array([10])), type: "public-key", transports: ["internal"] }],
      timeout: 30000,
      userVerification: "required",
    };

    const publicKey: any = buildPasskeyAuthenticationPublicKey(options);
    expect(Array.from(publicKey.challenge)).toEqual([8, 9]);
    expect(publicKey.rpId).toBe("example.com");
    expect(publicKey.timeout).toBe(30000);
    expect(publicKey.userVerification).toBe("required");
    expect(Array.from(publicKey.allowCredentials[0].id)).toEqual([10]);
    expect(publicKey.allowCredentials[0].transports).toEqual(["internal"]);
    expect("authenticatorSelection" in publicKey).toBe(false);
  });
});

describe("serializePasskeyAuthenticationCredential", () => {
  it("无toJSON时把认证响应转换为SimpleWebAuthn可接受的Base64URL JSON", () => {
    const credential = {
      id: "credential-id",
      type: "public-key",
      authenticatorAttachment: "platform",
      rawId: new Uint8Array([1, 2]).buffer,
      response: {
        clientDataJSON: new Uint8Array([3, 4]).buffer,
        authenticatorData: new Uint8Array([5, 6]).buffer,
        signature: new Uint8Array([7, 8]).buffer,
        userHandle: null,
      },
      getClientExtensionResults() {
        return { credProps: { rk: true } };
      },
    };

    const result: any = serializePasskeyAuthenticationCredential(credential);
    expect(result.id).toBe("credential-id");
    expect(result.rawId).toBe("credential-id");
    expect(result.response.clientDataJSON).toBe(bytesToBase64Url(new Uint8Array([3, 4])));
    expect(result.response.authenticatorData).toBe(bytesToBase64Url(new Uint8Array([5, 6])));
    expect(result.response.signature).toBe(bytesToBase64Url(new Uint8Array([7, 8])));
    expect(result.response.userHandle).toBeUndefined();
    expect(result.authenticatorAttachment).toBe("platform");
    expect(result.clientExtensionResults).toEqual({ credProps: { rk: true } });
  });

  it("Base64URL解码兼容缺失padding", () => {
    expect(Array.from(base64UrlToUint8Array("AQI"))).toEqual([1, 2]);
    expect(Array.from(base64UrlToUint8Array("AQI="))).toEqual([1, 2]);
  });
});
