import { request } from "/src/api/service";

const apiPrefix = "/sys/user/access";

export const sysUserAccessApi = {
  async GetList(query: any) {
    return await request({
      url: apiPrefix + "/page",
      method: "post",
      data: query,
    });
  },

  async DelObj(id: number) {
    return await request({
      url: apiPrefix + "/delete",
      method: "post",
      params: { id },
    });
  },

  async GetSimpleUserByIds(ids: number[]) {
    return await request({
      url: "/sys/authority/user/getSimpleUserByIds",
      method: "post",
      data: { ids },
    });
  },
};
