// @ts-ignore
import { request } from "/@/api/service";

export async function GetPage(data: unknown) {
  return await request({ url: "/sys/register-invite/page", method: "post", data });
}

export async function Create(data: { expiresDays?: number; remark?: string; maxUses?: number; unlimited?: boolean }) {
  return await request({ url: "/sys/register-invite/create", method: "post", data });
}

export async function EnableInviteMode() {
  const settings = await request({ url: "/sys/settings/getSysSettings", method: "post" });
  return await request({
    url: "/sys/settings/saveSysSettings",
    method: "post",
    data: {
      public: { ...(settings?.public || {}), registerMode: "invite", registerEnabled: false },
      private: settings?.private || {},
    },
  });
}

export async function Disable(id: number) {
  return await request({ url: "/sys/register-invite/disable", method: "post", data: { id } });
}

export async function UpdateRemark(data: { id: number; remark?: string }) {
  return await request({ url: "/sys/register-invite/updateRemark", method: "post", data });
}
