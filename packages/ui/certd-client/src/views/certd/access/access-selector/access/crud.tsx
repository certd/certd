// @ts-ignore
import { ref } from "vue";
import { getCommonColumnDefine } from "/@/views/certd/access/common";
import { AddReq, CreateCrudOptionsProps, CreateCrudOptionsRet, DelReq, dict, EditReq, UserPageQuery, UserPageRes } from "@fast-crud/fast-crud";
import { useI18n } from "/src/locales";
import { useProjectStore } from "/@/store/project";
import { useDicts } from "../../../dicts";

export default function ({ crudExpose, context }: CreateCrudOptionsProps): CreateCrudOptionsRet {
  const { t } = useI18n();
  const { crudBinding } = crudExpose;
  const { props, ctx, api } = context;
  const lastResRef = ref();
  const pageRequest = async (query: UserPageQuery): Promise<UserPageRes> => {
    query.query = query.query || {};
    if (props.subtype) {
      query.query.subtype = props.subtype;
    } else {
      delete query.query.subtype;
    }
    return await context.api.GetList(query);
  };
  const editRequest = async (req: EditReq) => {
    const { form, row } = req;
    form.id = row.id;
    form.type = props.type;
    delete form.access;
    delete form.keyId;
    const res = await context.api.UpdateObj(form);
    lastResRef.value = res;
    return res;
  };
  const delRequest = async (req: DelReq) => {
    const { row } = req;
    return await context.api.DelObj(row.id);
  };

  const addRequest = async (req: AddReq) => {
    const { form } = req;
    form.type = props.type;
    delete form.access;
    const res = await context.api.AddObj(form);
    lastResRef.value = res;
    return res;
  };

  const rowSelectionType: "radio" | "checkbox" = props.multiple ? "checkbox" : "radio";
  const value = props.modelValue;
  const selectedRowKeys = ref<(number | string)[]>(Array.isArray(value) ? value : value ? [value] : []);

  const onSelectChange = (keys: (number | string)[]) => {
    selectedRowKeys.value = keys;
    if (props.multiple) {
      ctx.emit("update:modelValue", keys);
    } else {
      ctx.emit("update:modelValue", keys[0]);
    }
  };
  const { myProjectDict } = useDicts();
  const typeRef = ref("aliyun");
  context.typeRef = typeRef;
  const commonColumnsDefine = getCommonColumnDefine(crudExpose, typeRef, api, props.subtype);
  commonColumnsDefine.type.form.component.disabled = true;
  const projectStore = useProjectStore();
  return {
    typeRef,
    crudOptions: {
      request: {
        pageRequest,
        addRequest,
        editRequest,
        delRequest,
      },
      toolbar: {
        show: false,
      },
      search: {
        show: true,
        initialForm: {
          ...projectStore.getSearchForm(),
        },
      },
      form: {
        wrapper: {
          width: "1050px",
        },
      },

      rowHandle: {
        width: 200,
      },
      table: {
        scroll: {
          x: 800,
        },
        rowSelection: {
          type: rowSelectionType,
          selectedRowKeys,
          preserveSelectedRowKeys: true,
          onChange: onSelectChange,
        },
        customRow: (record: { id: number | string }) => {
          return {
            onClick: () => {
              if (!props.multiple) {
                onSelectChange([record.id]);
              }
            }, // 点击行
          };
        },
        remove: {
          confirmMessage: "授权如果已经被使用，可能会导致流水线无法正常运行，请谨慎操作",
        },
      },
      columns: {
        id: {
          title: "ID",
          key: "id",
          type: "number",
          column: {
            width: 50,
            order: -999,
          },
          form: {
            show: false,
          },
        },
        name: {
          title: t("certd.common.name"),
          search: {
            show: true,
          },
          type: ["text"],
          form: {
            rules: [{ required: true, message: t("certd.common.pleaseEnterName") }],
            helper: t("certd.access.nameHelper"),
            order: -2,
          },
          column: {
            width: 200,
            order: -2,
          },
        },
        from: {
          title: t("certd.access.level"),
          type: "dict-select",
          dict: dict({
            data: [
              { label: t("certd.access.system"), value: "sys" },
              { label: t("certd.common.usera"), value: "user" },
            ],
          }),
          search: {
            show: false,
          },
          form: {
            show: false,
          },
          column: {
            width: 100,
            align: "center",
            component: {
              color: "auto",
            },
            order: 10,
          },
          valueBuilder: ({ row, key, value }) => {
            row[key] = row.userId != 0 ? "user" : "sys";
          },
        },
        ...commonColumnsDefine,
        projectId: {
          title: t("certd.common.fields.projectName"),
          type: "dict-select",
          dict: myProjectDict,
          form: {
            show: false,
          },
        },
      },
    },
  };
}
