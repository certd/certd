import { request } from "/src/api/service";

export interface RegisterReq {
  type?: string;
  username: string;
  password: string;
  confirmPassword?: string;
  inviteCode?: string;
  inviteToken?: string;
}
/**
 * @description: Login interface parameters
 */
export interface LoginReq {
  username: string;
  password: string;
}

export interface SmsLoginReq {
  mobile: string;
  phoneCode: string;
  smsCode: string;
  randomStr: string;
  inviteCode?: string;
}

export interface ForgotPasswordReq {
  type: "mobile" | "email";
  input: string;
  phoneCode?: string;
  validateCode: string;

  password: string;
  confirmPassword: string;
}

export interface UserInfoRes {
  id: string | number;
  username: string;
  nickName: string;
  avatar?: string;
  roleIds: number[];
  isWeak?: boolean;
  needInitPassword?: boolean;
  validTime?: number;
  status?: number;
}

export interface LoginRes {
  token: string;
  expire: number;
}

export async function register(user: RegisterReq): Promise<UserInfoRes> {
  return await request({
    url: "/register",
    method: "post",
    data: user,
  });
}

export async function forgotPassword(data: ForgotPasswordReq): Promise<any> {
  return await request({
    url: "/forgotPassword",
    method: "post",
    data: data,
  });
}
export async function logout() {
  return await request({
    url: "/logout",
    method: "post",
  });
}

export async function login(data: LoginReq): Promise<LoginRes> {
  //如果开启了登录与权限模块，则真实登录
  return await request({
    url: "/login",
    method: "post",
    data,
  });
}

export async function loginBySms(data: SmsLoginReq): Promise<LoginRes> {
  //如果开启了登录与权限模块，则真实登录
  return await request({
    url: "/loginBySms",
    method: "post",
    data,
  });
}

export async function mine(): Promise<UserInfoRes> {
  return await request({
    url: "/mine/info",
    method: "post",
  });
}

export async function loginByTwoFactor(data: any) {
  return await request({
    url: "/loginByTwoFactor",
    method: "post",
    data,
  });
}

export async function OauthProviders() {
  return await request({
    url: "/oauth/providers",
    method: "post",
  });
}

export async function generatePasskeyRegistrationOptions() {
  return await request({
    url: "/passkey/generateRegistration",
    method: "post",
  });
}

export async function verifyPasskeyRegistration(response: any, challenge: string) {
  return await request({
    url: "/passkey/verifyRegistration",
    method: "post",
    data: { response, challenge },
  });
}

export async function generatePasskeyAuthenticationOptions() {
  return await request({
    url: "/passkey/generateAuthentication",
    method: "post",
  });
}

export async function loginByPasskey(form: { credential: any; challenge: string }) {
  return await request({
    url: "/loginByPasskey",
    method: "post",
    data: form,
    // Passkey 验证失败返回 401，保留登录页的公开设置和其他登录入口。
    skipLogoutOnUnauthorized: true,
  });
}

export async function generateTwoFactorPasskeyAuthentication(form: { loginId: string }) {
  return await request({
    url: "/twoFactor/passkey/generateAuthentication",
    method: "post",
    data: form,
  });
}

export async function loginByTwoFactorPasskey(form: { loginId: string; credential: any; challenge: string }) {
  return await request({
    url: "/loginByPasskeyTwoFactor",
    method: "post",
    data: form,
  });
}

export async function registerPasskey(form: { response: any; challenge: string }) {
  return await request({
    url: "/passkey/register",
    method: "post",
    data: form,
  });
}
