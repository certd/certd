const INVITE_STORAGE_KEY = "certd_invite_code";
const REGISTER_INVITE_TOKEN_STORAGE_KEY = "certd_register_invite_token";
const INVITE_TTL = 3 * 24 * 60 * 60 * 1000;
const REGISTER_INVITE_TOKEN_TTL = 30 * 24 * 60 * 60 * 1000;

export type InviteCache = {
  code: string;
  expiresAt: number;
};

type RegisterInviteTokenCache = {
  token: string;
  expiresAt: number;
};

function normalizeInviteCode(code?: string | null) {
  return code?.trim().toUpperCase();
}

export const inviteUtils = {
  save(code?: string | null) {
    const normalized = normalizeInviteCode(code);
    if (!normalized) {
      return;
    }
    const cache: InviteCache = {
      code: normalized,
      expiresAt: Date.now() + INVITE_TTL,
    };
    localStorage.setItem(INVITE_STORAGE_KEY, JSON.stringify(cache));
  },

  get() {
    const text = localStorage.getItem(INVITE_STORAGE_KEY);
    if (!text) {
      return "";
    }
    try {
      const cache = JSON.parse(text) as InviteCache;
      if (!cache.code || !cache.expiresAt || cache.expiresAt < Date.now()) {
        localStorage.removeItem(INVITE_STORAGE_KEY);
        return "";
      }
      return cache.code;
    } catch (e) {
      localStorage.removeItem(INVITE_STORAGE_KEY);
      return "";
    }
  },

  clear() {
    localStorage.removeItem(INVITE_STORAGE_KEY);
  },

  saveRegisterToken(token?: string | null) {
    const normalized = token?.trim();
    if (!normalized) {
      return;
    }
    const cache: RegisterInviteTokenCache = {
      token: normalized,
      expiresAt: Date.now() + REGISTER_INVITE_TOKEN_TTL,
    };
    sessionStorage.setItem(REGISTER_INVITE_TOKEN_STORAGE_KEY, JSON.stringify(cache));
  },

  getRegisterToken() {
    const text = sessionStorage.getItem(REGISTER_INVITE_TOKEN_STORAGE_KEY);
    if (!text) {
      return "";
    }
    try {
      const cache = JSON.parse(text) as RegisterInviteTokenCache;
      if (!cache.token || !cache.expiresAt || cache.expiresAt < Date.now()) {
        sessionStorage.removeItem(REGISTER_INVITE_TOKEN_STORAGE_KEY);
        return "";
      }
      return cache.token;
    } catch (e) {
      sessionStorage.removeItem(REGISTER_INVITE_TOKEN_STORAGE_KEY);
      return "";
    }
  },

  clearRegisterToken() {
    sessionStorage.removeItem(REGISTER_INVITE_TOKEN_STORAGE_KEY);
  },

  captureFromLocation() {
    const hashQuery = window.location.hash?.split("?")[1] || "";
    const search = window.location.search?.replace(/^\?/, "") || "";
    const hashParams = new URLSearchParams(hashQuery);
    const searchParams = new URLSearchParams(search);
    const code = hashParams.get("inviteCode") || searchParams.get("inviteCode");
    const registerToken = hashParams.get("inviteToken") || searchParams.get("inviteToken");
    if (code) {
      this.save(code);
    }
    if (registerToken) {
      this.saveRegisterToken(registerToken);
    }
  },
};
