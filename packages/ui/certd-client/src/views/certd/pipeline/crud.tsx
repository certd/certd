import { AddReq, ColumnProps, CreateCrudOptionsProps, CreateCrudOptionsRet, DataFormatterContext, DelReq, dict, EditReq, UserPageQuery, UserPageRes, useUi } from "@fast-crud/fast-crud";
import { Modal, notification } from "ant-design-vue";
import dayjs from "dayjs";
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import * as api from "./api";
import { GetDetail } from "./api";
import { groupDictRef } from "./group/dicts";
import { useSettingStore } from "/@/store/settings";
import { useUserStore } from "/@/store/user";
import { useCertUpload } from "/@/views/certd/pipeline/cert-upload/use";
import { setRunnableIds } from "/@/views/certd/pipeline/certd-form/use";
import GroupSelector from "/@/views/certd/pipeline/group/group-selector.vue";
import { statusUtil } from "/@/views/certd/pipeline/pipeline/utils/util.status";
import { useCertViewer } from "/@/views/certd/pipeline/use";
import { useI18n } from "/src/locales";
import { useDicts } from "../dicts";
import { useProjectStore } from "/@/store/project";
import { useCrudPermission } from "/@/plugin/permission";

export default function ({ crudExpose, context: { selectedRowKeys, openCertApplyDialog, permission } }: CreateCrudOptionsProps): CreateCrudOptionsRet {
  const router = useRouter();
  const lastResRef = ref();

  const { t } = useI18n();

  const { hasActionPermission } = useCrudPermission({ permission });

  const { openUploadCreateDialog } = useCertUpload();

  const pageRequest = async (query: UserPageQuery): Promise<UserPageRes> => {
    return await api.GetList(query);
  };
  const editRequest = async ({ form, row }: EditReq) => {
    form.id = row.id;
    const res = await api.UpdateObj(form);
    lastResRef.value = res;
    return res;
  };
  const delRequest = async ({ row }: DelReq) => {
    return await api.DelObj(row.id);
  };

  const addRequest = async ({ form }: AddReq) => {
    if (form.content == null) {
      form.content = JSON.stringify({
        title: form.title,
      });
    } else {
      //复制的流水线
      delete form.status;
      delete form.lastHistoryTime;
      delete form.lastVars;
      delete form.createTime;
      delete form.id;
      delete form.webhook;
      let pipeline = form.content;
      if (typeof pipeline === "string" && pipeline.startsWith("{")) {
        pipeline = JSON.parse(form.content);
      }
      pipeline.title = form.title;
      pipeline = setRunnableIds(pipeline);
      form.content = JSON.stringify(pipeline);
    }

    const res = await api.AddObj(form);
    lastResRef.value = res;
    return res;
  };

  const { viewCert, downloadCert } = useCertViewer();
  const userStore = useUserStore();
  const settingStore = useSettingStore();

  const projectStore = useProjectStore();
  const { myProjectDict } = useDicts();
  const DEFAULT_WILL_EXPIRE_DAYS = settingStore.sysPublic.defaultWillExpireDays || settingStore.sysPublic.defaultCertRenewDays || 15;
  const pipelineTypeDictData = [
    { value: "cert", label: t("certd.pipeline.types.certApply") },
    { value: "cert_upload", label: t("certd.pipeline.types.certUpload") },
    { value: "custom", label: t("certd.pipeline.types.custom") },
    { value: "template", label: t("certd.pipeline.types.template") },
    { value: "cert_auto", label: t("certd.pipeline.types.certApply") },
  ];
  const disabledDictData = [
    { value: false, label: t("certd.common.fields.enabledLabel") },
    { value: true, label: t("certd.common.fields.disabledLabel") },
  ];

  function onDialogOpen(opt: any) {
    const searchForm = crudExpose.getSearchValidatedFormData();
    opt.initialForm = {
      groupId: searchForm.groupId,
      ...opt.initialForm,
    };
  }

  function getRecordValue(row: any, key: string) {
    return key.split(".").reduce((target, item) => target?.[item], row);
  }

  function findDictLabel(data: any[], value: any) {
    return data.find(item => item.value === value)?.label ?? value;
  }

  function formatValidTime(value: any) {
    if (!value || value <= 0) {
      return t("certd.pipeline.pi.permanentValid");
    }
    if (value < Date.now()) {
      return t("certd.pipeline.hasExpired");
    }
    return dayjs(value).format("YYYY-MM-DD");
  }

  function formatRemainingValidity(lastVars: any) {
    const expiresTime = lastVars?.certExpiresTime;
    if (!expiresTime) {
      return "-";
    }
    const leftDays = dayjs(expiresTime).diff(dayjs(), "day");
    if (leftDays < 0) {
      return t("certd.pipeline.hasExpired");
    }
    return `${leftDays}${t("certd.common.days")}`;
  }

  function formatListValue(value: any) {
    if (Array.isArray(value)) {
      return value.join(",");
    }
    return value ?? "";
  }

  function exportColumnFilter(col: ColumnProps) {
    if (!col.key || ["_index", "_selection", "rowHandle"].includes(col.key)) {
      return false;
    }
    if (col.key === "lastVars.certDomains") {
      return true;
    }
    return col.show !== false;
  }

  function exportDataFormatter(opts: DataFormatterContext) {
    const { row, originalRow, col, exportCol } = opts;
    const key = col.key;
    const value = getRecordValue(originalRow, key);

    if (key === "validTime") {
      row[key] = formatValidTime(value);
    } else if (key === "lastVars") {
      row[key] = formatRemainingValidity(value);
    } else if (key === "lastVars.certDomains") {
      row[key] = formatListValue(value);
    } else if (key === "status") {
      const status = statusUtil.get(value);
      row[key] = status ? t(`certd.pipeline.editor.${status.label}`) : value;
    } else if (key === "disabled") {
      row[key] = findDictLabel(disabledDictData, value);
    } else if (key === "type") {
      row[key] = findDictLabel(pipelineTypeDictData, value);
    } else if (key.includes("Time") && value) {
      row[key] = dayjs(value).format("YYYY-MM-DD HH:mm:ss");
    }

    if (col.width) {
      exportCol.width = col.width / 10;
    }
  }

  return {
    crudOptions: {
      request: {
        pageRequest,
        addRequest,
        editRequest,
        delRequest,
      },
      settings: {
        plugins: {
          //行选择插件，内置插件
          rowSelection: {
            //是否启用本插件
            enabled: true,
            order: -2,
            //合并在用户配置crudOptions之前还是之后
            before: true,
            props: {
              multiple: true,
              crossPage: false,
              selectedRowKeys,
              onSelectedChanged(selected) {
                console.log("已选择变化：", selected);
              },
            },
          },
        },
      },
      actionbar: {
        buttons: {
          add: {
            order: 99,
            show: false,
            icon: "ion:ios-add-circle-outline",
            text: t("certd.pipeline.customPipeline"),
          },
          addCertd: {
            order: 1,
            text: t("certd.pipeline.createCertdPipeline"),
            type: "primary",
            icon: "ion:ios-add-circle-outline",
            click() {
              openCertApplyDialog({ key: "CertApply" });
            },
            show: hasActionPermission("write"),
          },
          uploadCert: {
            order: 2,
            show: hasActionPermission("write"),
            text: t("certd.pipeline.commercialCertHosting"),
            type: "primary",
            tooltip: {
              slots: {
                title() {
                  return (
                    <ul>
                      <li>{t("certd.pipeline.tooltip.manualUploadOwnCert")}</li>
                      <li>{t("certd.pipeline.tooltip.noAutoApplyCommercialCert")}</li>
                      <li>{t("certd.pipeline.tooltip.manualUploadOnUpdate")}</li>
                    </ul>
                  );
                },
              },
            },
            icon: "ion:cloud-upload-outline",
            click() {
              const searchForm = crudExpose.getSearchValidatedFormData();
              openUploadCreateDialog({ defaultGroupId: searchForm.groupId });
            },
          },
        },
      },
      search: {
        initialForm: {
          ...projectStore.getSearchForm(),
        },
      },
      form: {
        afterSubmit({ form, res, mode }) {
          if (mode === "add") {
            router.push({ path: "/cert/pipeline/detail", query: { id: res.id, editMode: "true" } });
          }
        },
        wrapper: {
          onOpen: onDialogOpen,
        },
      },
      table: {
        scroll: { x: 1500 },
        remove: {
          confirmTitle: t("certd.pipeline.table.confirmDeleteTitle"),
          confirmMessage: t("certd.pipeline.table.confirmDeleteMessage"),
        },
      },
      toolbar: {
        buttons: {
          export: {
            show: true,
          },
        },
        export: {
          dataFrom: "search",
          columnFilter: exportColumnFilter,
          dataFormatter: exportDataFormatter,
        },
      },
      tabs: {
        name: "groupId",
        show: true,
      },
      rowHandle: {
        width: 200,
        fixed: "right",
        dropdown: {
          show: true,
        },
        buttons: {
          play: {
            order: -999,
            title: t("certd.pipeline.play.runPipeline"),
            tooltip: { title: t("certd.pipeline.play.runPipeline") },
            type: "link",
            icon: "ant-design:play-circle-outlined",
            click({ row }) {
              Modal.confirm({
                title: t("certd.pipeline.play.confirm"),
                content: t("certd.pipeline.play.confirmTrigger"),
                async onOk() {
                  await api.Trigger(row.id);
                  notification.success({ message: t("certd.pipeline.play.pipelineStarted") });
                },
              });
            },
          },
          view: {
            show: false,
            click({ row }) {
              router.push({ path: "/cert/pipeline/detail", query: { id: row.id, editMode: "false" } });
            },
          },
          copy: {
            show: hasActionPermission("write"),
            click: async context => {
              settingStore.checkPlus();
              const { ui } = useUi();
              // @ts-ignore
              let row = context[ui.tableColumn.row];
              const info = await GetDetail(row.id);
              row = info.pipeline;
              row.content = JSON.parse(row.content);
              row.title = row.title + "_copy";
              await crudExpose.openAdd({
                row: row,
                index: context.index,
              });
            },
            class: "need-plus",
          },
          config: {
            show: hasActionPermission("write"),
            order: 1,
            title: t("certd.pipeline.actions.editPipeline"),
            type: "link",
            dropdown: true,
            icon: "ant-design:edit-outlined",
            click({ row }) {
              router.push({ path: "/cert/pipeline/detail", query: { id: row.id, editMode: "true" } });
            },
          },
          edit: {
            show: hasActionPermission("write"),
            order: 2,
            title: t("certd.pipeline.actions.editConfigGroup"),
            icon: "ant-design:setting-outlined",
            dropdown: true,
          },
          viewCert: {
            order: 3,
            title: t("certd.pipeline.actions.viewCertificate"),
            tooltip: { title: t("certd.pipeline.actions.viewCertificate") },
            type: "link",
            icon: "ph:certificate",
            async click({ row }) {
              await viewCert(row.id);
            },
          },
          download: {
            order: 4,
            type: "link",
            title: t("certd.pipeline.actions.downloadCertificate"),
            tooltip: { title: t("certd.pipeline.actions.downloadCertificate") },
            icon: "ant-design:download-outlined",
            async click({ row }) {
              await downloadCert(row.id);
            },
          },
          remove: {
            order: 5,
            dropdown: true,
          },
        },
      },
      columns: {
        id: {
          title: "ID",
          key: "id",
          type: "number",
          search: {
            show: true,
            col: { span: 2 },
          },
          column: {
            width: 100,
          },
          form: {
            show: false,
          },
        },
        userId: {
          title: t("certd.common.fields.userId"),
          type: "number",
          search: {
            show: computed(() => {
              return userStore.isAdmin && settingStore.sysPublic.managerOtherUserPipeline;
            }),
            col: { span: 2 },
          },
          form: {
            show: false,
          },
          column: {
            show: computed(() => {
              return userStore.isAdmin && settingStore.sysPublic.managerOtherUserPipeline;
            }),
            width: 100,
          },
        },
        title: {
          title: t("certd.common.fields.pipelineName"),
          type: "link",
          search: {
            show: true,
            title: t("certd.common.fields.keyword"),
            component: {
              name: "a-input",
            },
            col: { span: 3 },
          },
          form: {
            rules: [{ required: true, message: t("certd.common.fields.required") }],
          },
          column: {
            width: 350,
            ellipsis: true,
            sorter: true,
            showTitle: true,
            cellRender: ({ row, value }) => {
              return <router-link to={{ path: "/cert/pipeline/detail", query: { id: row.id, editMode: false } }}>{value}</router-link>;
            },
          },
        },
        // content: {
        //   title: t("certd.common.fields.pipelineContent"),
        //   form: { show: false },
        //   column: {
        //     show: false,
        //   },
        //   valueBuilder({ row }) {
        //     if (row.content) {
        //       row.content = JSON.parse(row.content);
        //       const pipeline = row.content;
        //       let stepCount = 0;
        //       eachStages(pipeline.stages, (item, runnableType) => {
        //         if (runnableType === "step") {
        //           stepCount++;
        //         }
        //       });
        //       row._stepCount = stepCount;
        //       if (pipeline.triggers) {
        //         row._triggerCount = pipeline.triggers?.length > 0 ? pipeline.triggers.length : "-";
        //       }
        //     }
        //   },
        //   valueResolve({ row }) {
        //     if (row.content) {
        //       row.content = JSON.stringify(row.content);
        //     }
        //   },
        // },
        triggerCount: {
          title: t("certd.common.fields.scheduledTaskCount"),
          type: "number",
          column: {
            align: "center",
            width: 120,
            show: false,
            sorter: true,
          },
          form: {
            show: false,
          },
        },
        stepCount: {
          title: t("certd.common.fields.deployTaskCount"),
          type: "number",
          form: { show: false },
          column: {
            align: "center",
            width: 100,
          },
        },
        lastVars: {
          title: t("certd.common.fields.remainingValidity"),
          type: "number",
          form: {
            show: false,
          },
          column: {
            cellRender({ row }) {
              const { certEffectiveTime: effectiveTime, certExpiresTime: expiresTime } = row?.lastVars || {};
              if (!expiresTime) {
                return "-";
              }
              // 申请时间 ps:此处为证书在certd创建的时间而非实际证书申请时间
              const applyDate = dayjs(effectiveTime ?? Date.now()).format("YYYY-MM-DD");
              // 失效时间
              const expireDate = dayjs(expiresTime).format("YYYY-MM-DD");
              // 有效天数 ps:此处证书最小设置为90d
              let effectiveDays = Math.max(90, dayjs(expiresTime).diff(applyDate, "day"));
              const fixedCertExpireDays = settingStore.sysPublic.fixedCertExpireDays;
              if (fixedCertExpireDays && fixedCertExpireDays > 0) {
                effectiveDays = fixedCertExpireDays;
              }
              // 距离失效时间剩余天数
              const leftDays = dayjs(expiresTime).diff(dayjs(), "day");
              const color = leftDays < DEFAULT_WILL_EXPIRE_DAYS ? "red" : "#389e0d";
              const percent = (leftDays / effectiveDays) * 100;
              const textColor = leftDays < DEFAULT_WILL_EXPIRE_DAYS ? "red" : leftDays > 60 ? "#389e0d" : "";
              const format = () => {
                return <span style={{ color: textColor }}>{`${leftDays}${t("certd.common.days")}`}</span>;
              };
              // console.log('cellRender', 'effectiveDays', effectiveDays, 'expiresTime', expiresTime, 'applyTime', applyTime, 'percent', percent, row)
              return <a-progress title={expireDate + t("certd.common.expires")} percent={percent} strokeColor={color} format={format} />;
            },
            width: 150,
          },
        },
        "lastVars.certDomains": {
          title: t("certd.common.fields.certDomains"),
          type: "text",
          form: {
            show: false,
          },
          column: {
            width: 260,
            show: false,
            ellipsis: true,
            showTitle: true,
          },
        },
        "lastVars.certEffectiveTime": {
          title: t("certd.common.fields.effectiveTime"),
          search: {
            show: false,
          },
          type: "datetime",
          form: {
            show: false,
          },
          column: {
            sorter: false,
            show: false,
            width: 150,
            align: "center",
          },
        },
        "lastVars.certExpiresTime": {
          title: t("certd.common.fields.expiryTime"),
          search: {
            show: false,
          },
          type: "datetime",
          form: {
            show: false,
          },
          column: {
            sorter: false,
            width: 150,
            align: "center",
          },
        },
        status: {
          title: t("certd.common.fields.status"),
          type: "dict-select",
          search: {
            show: true,
            col: { span: 2 },
          },
          dict: dict({
            data: statusUtil.getOptions(t),
          }),
          form: {
            show: false,
          },
          column: {
            sorter: true,
            width: 120,
            align: "center",
          },
        },
        lastHistoryTime: {
          title: t("certd.common.fields.lastRun"),
          type: "datetime",
          form: {
            show: false,
          },
          column: {
            sorter: true,
            width: 150,
            align: "center",
          },
        },
        nextRunTime: {
          title: t("certd.common.fields.nextRunTime"),
          type: "datetime",
          form: {
            show: false,
          },
          column: {
            sorter: true,
            width: 150,
            align: "center",
          },
        },
        disabled: {
          title: t("certd.common.fields.enabled"),
          type: "dict-switch",
          search: {
            show: true,
            col: {
              span: 2,
            },
          },
          dict: dict({
            data: disabledDictData,
          }),
          form: {
            value: false,
            show: false,
          },
          column: {
            sorter: true,
            width: 100,
            align: "center",
            component: {
              name: "fs-dict-switch",
              vModel: "checked",
            },
            async valueChange({ row, key, value }) {
              return await api.ToggleDisabled({
                id: row.id,
                disabled: value,
              });
            },
          },
        },
        groupId: {
          title: t("certd.common.fields.group"),
          type: "dict-select",
          search: {
            show: true,
          },
          dict: groupDictRef,
          form: {
            component: {
              name: GroupSelector,
              vModel: "modelValue",
              on: {
                refresh: async () => {
                  await groupDictRef.reloadDict();
                },
              },
            },
          },
          column: {
            width: 130,
            align: "center",
            component: {
              color: "auto",
            },
            sorter: true,
          },
        },
        type: {
          title: t("certd.common.fields.type"),
          type: "dict-select",
          search: {
            show: true,
            col: { span: 2 },
          },
          dict: dict({
            data: pipelineTypeDictData,
          }),
          form: {
            show: false,
            value: "custom",
          },
          column: {
            sorter: true,
            width: 110,
            align: "center",
            show: true,
            component: {
              color: "auto",
            },
          },
        },
        remainDays: {
          title: t("certd.pipeline.filterRemainingDays"),
          type: "dict-select",
          search: {
            show: true,
            col: { span: 2 },
          },
          dict: dict({
            data: [
              { value: "15", label: t("certd.pipeline.filterRemainingDays15") },
              { value: "30", label: t("certd.pipeline.filterRemainingDays30") },
              { value: "60", label: t("certd.pipeline.filterRemainingDays60") },
            ],
          }),
          form: {
            show: false,
          },
          column: {
            show: false,
          },
        },
        order: {
          title: t("certd.common.fields.order"),
          type: "number",
          column: {
            sorter: true,
            align: "center",
            width: 80,
          },
          form: {
            value: 0,
          },
        },
        keepHistoryCount: {
          title: t("certd.common.fields.keepHistoryCount"),
          type: "number",
          form: {
            value: 20,
            helper: t("certd.common.fields.keepHistoryHelper"),
          },
          column: {
            width: 130,
            show: false,
            sorter: true,
          },
        },
        validTime: {
          title: t("certd.pipeline.pi.validTime"),
          type: "date",
          form: {
            show: computed(() => {
              return settingStore.isPlus && settingStore.sysPublic.pipelineValidTimeEnabled && userStore.isAdmin;
            }),
            helper: t("certd.pipeline.pi.validTimeHelper"),
            valueResolve({ form, key, value }) {
              if (value) {
                form[key] = value.valueOf();
              }
            },
            valueBuilder({ form, key, value }) {
              if (value) {
                form[key] = dayjs(value);
              }
            },
            component: {
              presets: [
                { label: t("certd.pipeline.dates.months", { count: 3 }), value: dayjs().add(3, "month") },
                { label: t("certd.pipeline.dates.months", { count: 6 }), value: dayjs().add(6, "month") },
                { label: t("certd.pipeline.dates.years", { count: 1 }), value: dayjs().add(1, "year") },
                { label: t("certd.pipeline.dates.years", { count: 2 }), value: dayjs().add(2, "year") },
                { label: t("certd.pipeline.dates.years", { count: 3 }), value: dayjs().add(3, "year") },
                { label: t("certd.pipeline.dates.years", { count: 4 }), value: dayjs().add(4, "year") },
                { label: t("certd.pipeline.dates.years", { count: 5 }), value: dayjs().add(5, "year") },
                { label: t("certd.pipeline.dates.years", { count: 6 }), value: dayjs().add(6, "year") },
              ],
            },
          },
          column: {
            show: computed(() => {
              return settingStore.isPlus && settingStore.sysPublic.pipelineValidTimeEnabled;
            }),
            sorter: true,
            width: 155,
            align: "center",
            cellRender({ value }) {
              if (!value || value <= 0) {
                return t("certd.pipeline.pi.permanentValid");
              }
              if (value < Date.now()) {
                return t("certd.pipeline.hasExpired");
              }
              return dayjs(value).format("YYYY-MM-DD");
            },
          },
        },
        projectId: {
          title: t("certd.common.fields.projectName"),
          type: "dict-select",
          dict: myProjectDict,
          form: {
            show: false,
          },
          column: {
            show: computed(() => {
              return settingStore.isEnterprise;
            }),
            width: 120,
            align: "center",
            sorter: true,
          },
        },
        updateTime: {
          title: t("certd.common.fields.updateTime"),
          type: "datetime",
          form: {
            show: false,
          },
          column: {
            width: 125,
            show: false,
            sorter: true,
          },
        },
      },
    },
  };
}
