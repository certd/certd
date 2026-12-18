// @ts-ignore
import { request } from "/@/api/service";
const apiPrefix = "/user/settings";
export type UserTwoFactorSetting = {
  loginEnabled: boolean;
  authenticator: {
    enabled: boolean;
    verified: boolean;
  };
};

export type AuthenticatorSaveReq = {
  verifyCode?: string;
};

export async function TwoFactorSettingsGet() {
  const res = await request({
    url: apiPrefix + "/twoFactor/get",
    method: "post",
  });
  if (!res) {
    return {};
  }
  return res as UserTwoFactorSetting;
}

export async function TwoFactorSettingsSave(req: { loginEnabled: boolean; password?: string; verifyCode?: string }) {
  return await request({
    url: apiPrefix + "/twoFactor/save",
    method: "post",
    data: req,
  });
}

export async function TwoFactorAuthenticatorGet(req?: { password?: string; verifyCode?: string }) {
  const res = await request({
    url: apiPrefix + "/twoFactor/authenticator/qrcode",
    method: "post",
    data: req,
  });
  return res as { qrcode: string; link: string; secret: string }; //base64
}

export async function TwoFactorAuthenticatorSave(req: AuthenticatorSaveReq) {
  return await request({
    url: apiPrefix + "/twoFactor/authenticator/save",
    method: "post",
    data: req,
  });
}

export async function TwoFactorAuthenticatorOff(password: string, verifyCode: string) {
  return await request({
    url: apiPrefix + "/twoFactor/authenticator/off",
    method: "post",
    data: { password, verifyCode },
  });
}
