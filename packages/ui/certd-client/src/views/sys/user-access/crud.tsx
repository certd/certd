import { CreateCrudOptionsRet, DelReq, dict, UserPageQuery, UserPageRes } from "@fast-crud/fast-crud";
import createCrudOptionsUser from "/@/views/sys/authority/user/crud";
import { sysUserAccessApi } from "./api";

export default function (): CreateCrudOptionsRet {
  const pageRequest = async (query: UserPageQuery): Promise<UserPageRes> => {
    return await sysUserAccessApi.GetList(query);
  };

  const delRequest = async ({ row }: DelReq) => {
    return await sysUserAccessApi.DelObj(row.id);
  };

  const userDict = dict({
    async getNodesByValues(ids: number[]) {
      return await sysUserAccessApi.GetSimpleUserByIds(ids);
    },
    value: "id",
    label: "nickName",
  });

  return {
    crudOptions: {
      request: {
        pageRequest,
        delRequest,
      },
      actionbar: {
        show: false,
      },
      toolbar: {
        show: false,
      },
      rowHandle: {
        fixed: "right",
        width: 90,
        buttons: {
          view: { show: false },
          copy: { show: false },
          edit: { show: false },
          remove: { show: true },
        },
      },
      columns: {
        id: {
          title: "ID",
          type: "number",
          search: { show: true },
          column: { width: 90 },
          form: { show: false },
        },
        userId: {
          title: "用户",
          type: "table-select",
          dict: userDict,
          search: { show: true },
          column: { width: 180 },
          form: {
            show: false,
            component: {
              crossPage: true,
              multiple: false,
              select: {
                placeholder: "点击选择用户",
              },
              createCrudOptions: createCrudOptionsUser,
            },
          },
        },
        name: {
          title: "授权名称",
          type: "text",
          search: { show: true },
          column: { width: 240, ellipsis: true },
          form: { show: false },
        },
        type: {
          title: "授权类型",
          type: "text",
          search: { show: true },
          column: { width: 180 },
          form: { show: false },
        },
        subtype: {
          title: "授权子类型",
          type: "text",
          column: { width: 180 },
          form: { show: false },
        },
        projectId: {
          title: "项目ID",
          type: "number",
          column: { width: 100, align: "center" },
          form: { show: false },
        },
        createTime: {
          title: "创建时间",
          type: "datetime",
          column: { width: 180 },
          form: { show: false },
        },
      },
    },
  };
}
