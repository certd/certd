import { compute, CreateCrudOptionsProps, CreateCrudOptionsRet, dict, UserPageQuery, UserPageRes } from "@fast-crud/fast-crud";
import { Modal, notification } from "ant-design-vue";
import { ref } from "vue";
import { useFormDialog } from "/@/use/use-dialog";
import { useI18n } from "/src/locales";
import * as api from "./api";

export default function ({ crudExpose }: CreateCrudOptionsProps): CreateCrudOptionsRet {
  const { t } = useI18n();
  const { openFormDialog } = useFormDialog();

  const pageRequest = async (query: UserPageQuery): Promise<UserPageRes> => {
    return await api.GetPage(query);
  };

  async function openGenerate() {
    const usageType = ref("once");
    await openFormDialog({
      title: t("certd.sys.settings.inviteGenerate"),
      wrapper: { width: 560 },
      initialForm: {
        expiresDays: 3,
        usageType: "once",
        maxUses: 10,
        remark: "",
      },
      columns: {
        expiresDays: {
          title: t("certd.sys.settings.inviteExpiresDays"),
          type: "number",
          form: {
            col: { span: 24 },
            component: { min: 1, max: 30 },
          },
        },
        usageType: {
          title: t("certd.sys.settings.inviteUsageType"),
          type: "text",
          form: {
            col: { span: 24 },
            valueChange: ({ value }: any) => {
              usageType.value = value;
            },
            component: {
              name: "a-select",
              vModel: "value",
              options: [
                { label: t("certd.sys.settings.inviteUsageOnce"), value: "once" },
                { label: t("certd.sys.settings.inviteUsageMultiple"), value: "multiple" },
                { label: t("certd.sys.settings.inviteUsageUnlimited"), value: "unlimited" },
              ],
            },
          },
        },
        maxUses: {
          title: t("certd.sys.settings.inviteMaxUses"),
          type: "number",
          form: {
            col: { span: 24 },
            helper: t("certd.sys.settings.inviteMaxUsesHelper"),
            component: {
              min: 2,
              max: 1000000,
              disabled: compute(() => usageType.value !== "multiple"),
            },
          },
        },
        remark: {
          title: t("certd.sys.settings.inviteRemark"),
          type: "text",
          form: {
            col: { span: 24 },
            component: { maxlength: 255 },
          },
        },
      },
      async onSubmit(form: any) {
        await api.EnableInviteMode();
        const data = {
          expiresDays: form.expiresDays,
          remark: form.remark,
          maxUses: form.usageType === "multiple" ? form.maxUses : 1,
          unlimited: form.usageType === "unlimited",
        };
        await api.Create(data);
        await crudExpose.doRefresh();
        notification.success({ message: t("certd.sys.settings.inviteCreated") });
      },
    });
  }

  async function updateRemark(row: any) {
    await openFormDialog({
      title: t("certd.sys.settings.inviteEditRemark"),
      wrapper: { width: 480 },
      initialForm: { remark: row.remark || "" },
      columns: {
        remark: {
          title: t("certd.sys.settings.inviteRemark"),
          type: "text",
          form: {
            col: { span: 24 },
            component: { maxlength: 255 },
          },
        },
      },
      async onSubmit(form: any) {
        await api.UpdateRemark({ id: row.id, remark: form.remark });
        await crudExpose.doRefresh();
        notification.success({ message: t("certd.sys.settings.inviteRemarkUpdated") });
      },
    });
  }

  function disableInvite(row: any) {
    Modal.confirm({
      title: t("certd.sys.settings.inviteDisable"),
      content: t("certd.sys.settings.inviteDisableConfirm"),
      okText: t("certd.common.confirm"),
      cancelText: t("certd.common.cancel"),
      okButtonProps: { danger: true },
      async onOk() {
        await api.Disable(row.id);
        await crudExpose.doRefresh();
        notification.success({ message: t("certd.sys.settings.inviteDisabled") });
      },
    });
  }

  const statusDict = dict({
    data: [
      { label: t("certd.sys.settings.inviteStatusActive"), value: "active", color: "success" },
      { label: t("certd.sys.settings.inviteStatusUsed"), value: "used", color: "processing" },
    ],
  });

  return {
    crudOptions: {
      request: { pageRequest },
      actionbar: {
        buttons: {
          add: { show: false },
          generate: {
            text: t("certd.sys.settings.inviteGenerate"),
            type: "primary",
            click: openGenerate,
          },
        },
      },
      rowHandle: {
        width: 180,
        fixed: "right",
        buttons: {
          view: { show: false },
          copy: { show: false },
          edit: { show: false },
          updateRemark: {
            text: t("certd.sys.settings.inviteEditRemark"),
            type: "link",
            click: ({ row }) => updateRemark(row),
          },
          disable: {
            text: t("certd.sys.settings.inviteDisable"),
            type: "link",
            show: compute(({ row }) => Number(row.maxUses) === 0 || Number(row.useCount) < Number(row.maxUses)),
            click: ({ row }) => disableInvite(row),
          },
          remove: { show: false },
        },
      },
      columns: {
        id: {
          title: "ID",
          type: "number",
          column: { width: 80 },
          form: { show: false },
        },
        inviteLink: {
          title: t("certd.sys.settings.inviteLink"),
          type: "text",
          column: {
            width: 360,
            ellipsis: true,
            cellRender: ({ value }) => {
              if (!value) {
                return <span>-</span>;
              }
              const link = new URL(String(value), window.location.origin).toString();
              return <fs-copyable modelValue={link}>{link}</fs-copyable>;
            },
          },
          form: { show: false },
        },
        expiresTime: {
          title: t("certd.sys.settings.inviteExpiresTime"),
          type: "datetime",
          column: { width: 180 },
          form: { show: false },
        },
        status: {
          title: t("certd.sys.settings.inviteStatus"),
          type: "dict-select",
          dict: statusDict,
          search: { show: true },
          column: { width: 100 },
          form: { show: false },
        },
        maxUses: {
          title: t("certd.sys.settings.inviteMaxUses"),
          type: "number",
          column: {
            width: 100,
            cellRender: ({ value }: any) => (Number(value) === 0 ? t("certd.sys.settings.inviteUsageUnlimited") : value),
          },
          form: { show: false },
        },
        useCount: {
          title: t("certd.sys.settings.inviteUseCount"),
          type: "number",
          column: { width: 100 },
          form: { show: false },
        },
        usedUserName: {
          title: t("certd.sys.settings.inviteUsedUser"),
          type: "text",
          column: { width: 150, ellipsis: true },
          form: { show: false },
        },
        usedTime: {
          title: t("certd.sys.settings.inviteUsedTime"),
          type: "datetime",
          column: { width: 180 },
          form: { show: false },
        },
        remark: {
          title: t("certd.sys.settings.inviteRemark"),
          type: "text",
          column: { width: 160, ellipsis: true },
          form: { show: false },
        },
        createTime: {
          title: t("certd.sys.settings.inviteCreateTime"),
          type: "datetime",
          column: { width: 180 },
          form: { show: false },
        },
      },
    },
  };
}
