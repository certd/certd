import { request } from "/src/api/service";

const apiPrefix = "/oauth";

export async function OauthLogin(type: string, forType?: string, from?: string, subtype?: string) {
  return await request({
    url: apiPrefix + `/login`,
    method: "post",
    data: {
      type,
      forType: forType || "login",
      from: from || "web",
      subtype,
    },
  });
}

export async function OauthToken(type: string, validationCode: string) {
  return await request({
    url: apiPrefix + `/token`,
    method: "post",
    data: {
      type,
      validationCode,
    },
  });
}

export async function AutoRegister(type: string, code: string, inviteCode?: string, inviteToken?: string) {
  return await request({
    url: apiPrefix + `/autoRegister`,
    method: "post",
    data: {
      validationCode: code,
      type,
      inviteCode,
      inviteToken,
    },
  });
}

export async function GetBindInfo(validationCode: string): Promise<{ type: string; openId: string; nickName: string; replacing: boolean; username: string }> {
  return await request({
    url: apiPrefix + "/bindInfo",
    method: "post",
    data: { validationCode },
  });
}

export async function GetBindPasskeyOptions(validationCode: string) {
  return await request({
    url: apiPrefix + "/bindPasskeyOptions",
    method: "post",
    data: { validationCode },
  });
}

export async function BindUser(validationCode: string, proof: { password: string } | { passkey: { credential: { id: string }; challenge: string } }) {
  return await request({
    url: apiPrefix + `/bind`,
    method: "post",
    data: {
      validationCode,
      ...proof,
      confirmed: true,
    },
  });
}

export async function GetOauthProviders() {
  return await request({
    url: apiPrefix + "/providers",
    method: "post",
  });
}
