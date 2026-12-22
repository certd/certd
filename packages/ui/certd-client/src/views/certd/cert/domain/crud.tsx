import { AddReq, compute, CreateCrudOptionsProps, CreateCrudOptionsRet, DelReq, dict, EditReq, UserPageQuery, UserPageRes } from "@fast-crud/fast-crud";
import { Modal, notification } from "ant-design-vue";
import { Ref, ref } from "vue";
import { useRouter } from "vue-router";
import * as api from "./api";
import { useDomainImportManage, useSyncExpirationProcess } from "./use";
import { Dicts } from "/@/components/plugins/lib/dicts";
import { useSettingStore } from "/@/store/settings";
import { useUserStore } from "/@/store/user";
import { createAccessApi } from "/@/views/certd/access/api";
import { useI18n } from "/src/locales";
export default function ({ crudExpose, context }: CreateCrudOptionsProps): CreateCrudOptionsRet {
  const router = useRouter();
  const { t } = useI18n();
  const { hasActionPermission } = context;
  const pageRequest = async (query: UserPageQuery): Promise<UserPageRes> => {
    return await api.GetList(query);
  };
  const editRequest = async ({ form, row }: EditReq) => {
    form.id = row.id;
    const res = await api.UpdateObj(form);
    return res;
  };
  const delRequest = async ({ row }: DelReq) => {
    return await api.DelObj(row.id);
  };

  const addRequest = async ({ form }: AddReq) => {
    const res = await api.AddObj(form);
    return res;
  };

  const userStore = useUserStore();
  const settingStore = useSettingStore();
  const selectedRowKeys: Ref<any[]> = ref([]);
  context.selectedRowKeys = selectedRowKeys;

  const accessApi = createAccessApi();
  const accessDict = dict({
    value: "id",
    label: "name",
    url: "accessDict",
    async getNodesByValues(ids: number[]) {
      return await accessApi.GetDictByIds(ids);
    },
  });

  const httpUploaderTypeDict = Dicts.uploaderTypeDict;

  const dnsProviderTypeDict = dict({
    url: "pi/dnsProvider/dnsProviderTypeDict",
  });

  const openDomainImportManageDialog = useDomainImportManage();
  const openSyncExpirationProcessDialog = useSyncExpirationProcess({ crudExpose });

  const subdomainConfirmed = ref(false);
  return {
    crudOptions: {
      settings: {
        plugins: {
          //这里使用行选择插件，生成行选择crudOptions配置，最终会与crudOptions合并
          rowSelection: {
            enabled: true,
            order: -2,
            before: true,
            // handle: (pluginProps,useCrudProps)=>CrudOptions,
            props: {
              multiple: true,
              crossPage: true,
              selectedRowKeys,
            },
          },
        },
      },
      request: {
        pageRequest,
        addRequest,
        editRequest,
        delRequest,
      },
      tabs: {
        name: "challengeType",
        show: true,
      },
      rowHandle: {
        minWidth: 200,
        fixed: "right",
      },
      form: {
        async beforeSubmit({ form }) {
          if (form.challengeType === "cname") {
            throw new Error(t("certd.certdomain.domain.cnameManagedInCnamePage"));
          }
          if (form.challengeType === "dns-persist") {
            throw new Error("DNS持久验证记录请在DNS持久验证记录页面管理");
          }
          if (form.challengeType === "dns") {
            const isSubdomain = await api.IsSubdomain({ domain: form.domain });
            if (isSubdomain && !subdomainConfirmed.value) {
              Modal.confirm({
                title: t("certd.certdomain.domain.subdomainConfirmTitle"),
                content: t("certd.certdomain.domain.subdomainConfirmContent", { domain: form.domain }),
                okText: t("common.confirm"),
                okType: "danger",
                onOk: () => {
                  subdomainConfirmed.value = true;
                  crudExpose.getFormWrapperRef().submit();
                },
              });
              return false;
            }
          }
        },
        afterSubmit({ form }) {
          subdomainConfirmed.value = false;
        },
      },
      actionbar: {
        buttons: {
          add: {
            icon: "ion:add-circle-outline",
          },
          import: {
            show: hasActionPermission("write"),
            title: t("certd.certdomain.domain.importFromProvider"),
            type: "primary",
            text: t("certd.certdomain.domain.importFromProvider"),
            // needPlus: true,
            icon: "mingcute:vip-1-line",
            click: async () => {
              await openDomainImportManageDialog({
                afterSubmit: res => {
                  crudExpose.doRefresh();
                },
              });
            },
          },
          syncExpirationDate: {
            show: hasActionPermission("write"),
            title: t("certd.certdomain.domain.syncExpirationDate"),
            type: "primary",
            icon: "ion:refresh-outline",
            text: t("certd.certdomain.domain.syncExpirationDate"),
            click: async () => {
              try {
                await api.SyncExpirationStart();
              } finally {
                await openSyncExpirationProcessDialog();
              }
            },
          },
          monitorSettingSave: {
            show: hasActionPermission("write"),
            title: t("certd.certdomain.domain.expirationMonitorSetting"),
            type: "primary",
            icon: "ion:save-outline",
            text: t("certd.certdomain.domain.expirationMonitorSetting"),
            click: async () => {
              router.push({
                path: "/cert/cert/domain/setting",
              });
            },
          },
        },
      },
      columns: {
        id: {
          title: "ID",
          key: "id",
          type: "number",
          column: {
            width: 80,
            order: -999,
          },
          form: {
            show: false,
          },
        },
        domain: {
          title: t("certd.certdomain.domain.domain"),
          type: "text",
          search: {
            show: true,
          },
          form: {
            required: true,
            order: 1,
            helper: t("certd.certdomain.domain.subdomainDnsHelper"),
          },
          editForm: {
            component: {
              disabled: false,
            },
          },
          column: {
            sorter: true,
            cellRender({ record }) {
              if (record.mappingDomain) {
                return (
                  <div title={`${record.domain}是${record.mappingDomain}的别名，校验时会自动使用${record.mappingDomain}创建txt记录进行验证`}>
                    {record.domain} -&gt; {record.mappingDomain}
                  </div>
                );
              }
              return record.domain;
            },
          },
        },
        mappingDomain: {
          title: t("certd.certdomain.domain.mappingDomain"),
          type: "text",
          form: {
            order: 99,
            helper: t("certd.certdomain.domain.mappingDomainHelper"),
            show: compute(({ form }) => form.challengeType === "dns"),
          },
          column: { show: false },
        },
        remark: {
          title: t("certd.monitor.columnRemark"),
          type: "textarea",
          form: { order: 100 },
          column: {
            width: 200,
            ellipsis: true,
            tooltip: true,
            sorter: true,
          },
        },
        expirationDate: {
          title: t("certd.certdomain.domain.expirationDate"),
          type: "date",
          form: {
            show: false,
          },
          column: {
            sorter: true,
          },
        },
        challengeType: {
          title: t("certd.certdomain.domain.challengeType"),
          type: "dict-select",
          dict: Dicts.challengeTypeDict,
          search: {
            show: true,
          },
          form: {
            required: true,
            order: 1,
            valueChange({ value }) {
              if (value === "cname") {
                Modal.confirm({
                  title: t("certd.certdomain.domain.gotoCnameTip"),
                  async onOk() {
                    router.push({
                      path: "/cert/cname/record",
                    });
                    crudExpose.getFormWrapperRef().close();
                  },
                });
              } else if (value === "dns-persist") {
                Modal.confirm({
                  title: "请前往 DNS 持久验证记录页面添加记录",
                  content: "DNS 持久验证需要先配置 ACME 账号和 _validation-persist 持久 TXT 记录，续期时不再增删 DNS 记录；当前仅 Google 证书可以申请。",
                  async onOk() {
                    router.push({
                      path: "/cert/cert/dns-persist",
                    });
                    crudExpose.getFormWrapperRef().close();
                  },
                });
              }
            },
          },
          column: {
            sorter: true,
            show: false,
          },
        },
        /**
         * challengeType varchar(50),
         *   dnsProviderType varchar(50),
         *   dnsProviderAccess bigint,
         *   httpUploaderType varchar(50),
         *   httpUploaderAccess bigint,
         *   httpUploadRootDir varchar(512),
         */
        dnsProviderType: {
          title: t("certd.certdomain.domain.dnsProviderType"),
          type: "dict-select",
          dict: dnsProviderTypeDict,
          form: {
            component: {
              name: "DnsProviderSelector",
            },
            show: compute(({ form }) => {
              return form.challengeType === "dns";
            }),
            required: true,
          },
          column: {
            show: false,
            component: {
              color: "auto",
            },
            sorter: true,
          },
        },
        dnsProviderAccess: {
          title: t("certd.certdomain.domain.dnsProviderAccess"),
          type: "dict-select",
          dict: accessDict,
          form: {
            component: {
              name: "AccessSelector",
              vModel: "modelValue",
              type: compute(({ form }) => {
                const type = form.dnsProviderType || "aliyun";
                return dnsProviderTypeDict?.dataMap[type]?.accessType;
              }),
            },
            show: compute(({ form }) => {
              return form.challengeType === "dns";
            }),
            required: true,
          },
          column: {
            show: false,
            component: {
              color: "auto",
            },
          },
        },
        httpUploaderType: {
          title: t("certd.certdomain.domain.httpUploaderType"),
          type: "dict-select",
          dict: Dicts.uploaderTypeDict,
          form: {
            show: compute(({ form }) => {
              return form.challengeType === "http";
            }),
            required: true,
          },
          column: {
            show: false,
            component: {
              color: "auto",
            },
            sorter: true,
          },
        },
        httpUploaderAccess: {
          title: t("certd.certdomain.domain.httpUploaderAccess"),
          type: "text",
          form: {
            component: {
              name: "AccessSelector",
              vModel: "modelValue",
              type: compute(({ form }) => {
                return form.httpUploaderType;
              }),
            },
            show: compute(({ form }) => {
              return form.challengeType === "http";
            }),
            required: true,
          },
          column: {
            show: false,
            component: {
              color: "auto",
            },
          },
        },
        httpUploadRootDir: {
          title: t("certd.certdomain.domain.httpUploadRootDir"),
          type: "text",
          form: {
            show: compute(({ form }) => {
              return form.challengeType === "http";
            }),
            required: true,
          },
          column: {
            show: false,
            component: {
              color: "auto",
            },
          },
        },
        challengeSetting: {
          title: t("certd.certdomain.domain.challengeSetting"),
          type: "text",
          form: { show: false },
          column: {
            width: 600,
            sorter: true,
            conditionalRender: false,
            cellRender({ row }) {
              if (row.challengeType === "dns") {
                return (
                  <div class={"flex"}>
                    <fs-values-format modelValue={row.challengeType} dict={Dicts.challengeTypeDict} color={"auto"}></fs-values-format>
                    <fs-values-format modelValue={row.dnsProviderType} dict={dnsProviderTypeDict} color={"auto"}></fs-values-format>
                    <fs-values-format class={"ml-5"} modelValue={row.dnsProviderAccess} dict={accessDict} color={"auto"}></fs-values-format>
                  </div>
                );
              } else if (row.challengeType === "http") {
                return (
                  <div class={"flex"}>
                    <fs-values-format modelValue={row.challengeType} dict={Dicts.challengeTypeDict} color={"auto"}></fs-values-format>
                    <fs-values-format modelValue={row.httpUploaderType} dict={httpUploaderTypeDict} color={"auto"}></fs-values-format>
                    <fs-values-format class={"ml-5"} modelValue={row.httpUploaderAccess} dict={accessDict} color={"auto"}></fs-values-format>
                    <a-tag class={"ml-5 flex items-center"}>
                      {t("certd.certdomain.domain.path")}: {row.httpUploadRootDir}
                    </a-tag>
                  </div>
                );
              }
            },
          },
        },
        fromType: {
          title: t("certd.certdomain.domain.fromType"),
          type: "dict-select",
          dict: Dicts.domainFromTypeDict,
          form: {
            show: false,
          },
          column: {
            component: {
              color: "auto",
            },
            show: false,
            sorter: true,
          },
        },
        disabled: {
          title: t("certd.certdomain.domain.disabled"),
          type: "dict-switch",
          search: { show: true },
          dict: dict({
            data: [
              { label: t("common.enabled"), value: false, color: "green" },
              { label: t("common.disabled"), value: true, color: "red" },
            ],
          }),
          form: {
            value: false,
            required: true,
            order: 110,
          },
          column: {
            width: 100,
            sorter: true,
          },
        },
        createTime: {
          title: t("certd.common.createTime"),
          type: "datetime",
          form: {
            show: false,
          },
          column: {
            sorter: true,
            width: 160,
            align: "center",
          },
        },
        updateTime: {
          title: t("certd.common.updateTime"),
          type: "datetime",
          form: {
            show: false,
          },
          column: {
            sorter: true,
            show: true,
          },
        },
      },
    },
  };
}
