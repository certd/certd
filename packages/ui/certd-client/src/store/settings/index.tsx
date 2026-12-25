import { defineStore } from "pinia";
import { notification } from "ant-design-vue";
import * as basicApi from "./api.basic";
import { AppInfo, HeaderMenus, InviteSetting, PlusInfo, PublicSettings, SiteEnv, SiteInfo, SuiteSetting, SysInstallInfo, SysPublicSetting } from "./api.basic";
import { useUserStore } from "../user";
import { mitter } from "/@/utils/util.mitt";
import { env } from "/@/utils/util.env";
import { updatePreferences } from "/@/vben/preferences";
import { useTitle } from "@vueuse/core";
import { utils } from "/@/utils";
import { cloneDeep, merge } from "lodash-es";
import { useI18n } from "/src/locales";
import dayjs from "dayjs";
import { $t } from "/src/locales";
export interface SettingState {
  sysPublic?: SysPublicSetting;
  installInfo?: {
    siteId: string;
    installTime?: number;
    bindUserId?: number;
    bindUrl?: string;
    bindUrl2?: string;
    accountServerBaseUrl?: string;
    appKey?: string;
  };
  siteInfo: SiteInfo;
  plusInfo?: PlusInfo;
  publicEdition: PublicSettings["edition"];
  siteEnv?: SiteEnv;
  headerMenus?: HeaderMenus;
  inited?: boolean;
  allSettingsLoaded: boolean;
  suiteSetting?: SuiteSetting;
  inviteSetting?: InviteSetting;
  app: {
    version?: string;
    time?: number;
    deltaTime?: number;
    releaseMode?: string;
  };
  productInfo: {
    notice?: string;
    plus: {
      name: string;
      price: number;
      price3: number;
      tooltip?: string;
      priceText?: string;
      discountText?: string;
    };
    comm: {
      name: string;
      price: number;
      price3: number;
      tooltip?: string;
      priceText?: string;
      discountText?: string;
    };
    app?: {
      minVersion?: string;
      minVersionTip?: string;
    };
  };
}

const defaultSiteInfo: SiteInfo = {
  title: env.TITLE || "Certd",
  slogan: env.SLOGAN || "让你的证书永不过期",
  logo: env.LOGO || "/static/images/logo/logo.svg",
  loginLogo: env.LOGIN_LOGO || "/static/images/logo/rect-block.svg",
  licenseTo: "",
  licenseToUrl: "",
};
export const useSettingStore = defineStore({
  id: "app.setting",
  state: (): SettingState => ({
    plusInfo: {
      isPlus: false,
      vipType: "free",
      isComm: false,
    },
    publicEdition: { isPlus: false, isComm: false },
    sysPublic: {
      registerEnabled: false,
      managerOtherUserPipeline: false,
      icpNo: env.ICP_NO || "",
      homePageEnabled: true,
      hideHomePluginList: false,
    },
    installInfo: {
      siteId: "",
      bindUserId: null,
      bindUrl: "",
      accountServerBaseUrl: "",
      appKey: "",
    },
    siteInfo: defaultSiteInfo,
    siteEnv: {
      agent: {
        enabled: undefined,
        contactText: "",
        contactLink: "",
      },
    },
    headerMenus: {
      menus: [],
    },
    suiteSetting: { enabled: false },
    inviteSetting: { enabled: false, levelEnabled: false, fixedCommissionRate: 10 },
    inited: false,
    allSettingsLoaded: false,
    app: {
      version: "",
      time: 0,
      deltaTime: 0,
      releaseMode: "latest",
    },
    productInfo: {
      notice: "",
      plus: {
        name: "专业版",
        price: 29.9,
        price3: 89.9,
      },
      comm: {
        name: "商业版",
        price: 399,
        price3: 899,
      },
      app: {
        minVersion: "",
        minVersionTip: "",
      },
    },
  }),
  getters: {
    getSysPublic(): SysPublicSetting {
      return this.sysPublic;
    },
    getInstallInfo(): SysInstallInfo {
      return this.installInfo;
    },
    isPerpetual(): boolean {
      return this.plusInfo?.isPlus && this.plusInfo?.expireTime === -1;
    },
    isPlus(): boolean {
      if (!this.allSettingsLoaded) {
        return this.publicEdition.isPlus;
      }
      return this.plusInfo?.isPlus && (this.plusInfo?.expireTime === -1 || this.plusInfo?.expireTime > new Date().getTime());
    },
    isComm(): boolean {
      if (!this.allSettingsLoaded) {
        return this.publicEdition.isComm;
      }
      return this.plusInfo?.isComm && (this.plusInfo?.expireTime === -1 || this.plusInfo?.expireTime > new Date().getTime());
    },
    isEnterprise(): boolean {
      return this.isPlus && this.sysPublic.adminMode === "enterprise";
    },
    isAgent(): boolean {
      return this.siteEnv?.agent?.enabled === true;
    },
    isCommOrAgent() {
      return this.isComm || this.isAgent;
    },
    expiresText() {
      if (this.plusInfo?.expireTime == null) {
        return "";
      }
      if (this.plusInfo?.expireTime === -1) {
        return "永久";
      }
      //@ts-ignore
      return dayjs(this.plusInfo?.expireTime).format("YYYY-MM-DD");
    },
    isForever() {
      //@ts-ignore
      return this.isPlus && this.plusInfo?.expireTime === -1;
    },
    vipLabel(): string {
      const { t } = useI18n();
      const vipLabelMap: any = {
        free: t("certd.vip.label.free"),
        plus: t("certd.vip.label.plus"),
        comm: t("certd.vip.label.comm"),
      };
      return vipLabelMap[this.plusInfo?.vipType || "free"];
    },
    getHeaderMenus(): any[] {
      // @ts-ignore
      let menus = this.headerMenus?.menus || [];
      menus = cloneDeep(menus);
      return utils.tree.treeMap(menus, (menu: any) => {
        return {
          ...menu,
          name: menu.title,
          path: menu.path ?? "/" + menu.title,
          meta: {
            title: menu.title,
            icon: menu.icon,
            link: menu.path,
            order: 99999,
          },
        };
      });
    },
    isSuiteEnabled(): boolean {
      // @ts-ignore
      return this.suiteSetting?.enabled === true;
    },
    isInviteCommissionEnabled(): boolean {
      return this.isComm && this.inviteSetting?.enabled === true;
    },
  },
  actions: {
    checkPlus() {
      if (!this.isPlus) {
        notification.warn({
          message: $t("certd.vip.needVipTip"),
        });
        mitter.emit("openVipModal");
        throw new Error($t("certd.vip.needVipTip"));
      }
    },
    async loadPublicSettings() {
      const settings = await basicApi.loadPublicSettings();
      if (this.allSettingsLoaded) {
        return;
      }
      merge(this.sysPublic, settings.sysPublic || {});
      this.publicEdition = settings.edition;
      this.initSiteInfo(settings.siteInfo || {});
    },
    async loadSysSettings() {
      const userStore = useUserStore();
      const token = userStore.getToken;
      if (!token) {
        return;
      }
      const allSettings = await basicApi.loadAllSettings();
      if (userStore.getToken !== token) {
        return;
      }
      merge(this.sysPublic, allSettings.sysPublic || {});
      merge(this.installInfo, allSettings.installInfo || {});
      merge(this.siteEnv, allSettings.siteEnv || {});
      merge(this.plusInfo, allSettings.plusInfo || {});
      merge(this.headerMenus, allSettings.headerMenus || {});
      merge(this.suiteSetting, allSettings.suiteSetting || {});
      merge(this.inviteSetting, allSettings.inviteSetting || {});
      this.allSettingsLoaded = true;
      //@ts-ignore
      this.initSiteInfo(allSettings.siteInfo || {});
      this.initAppInfo(allSettings.app || {});
    },
    initAppInfo(appInfo: AppInfo) {
      this.app.time = appInfo.time;
      this.app.version = appInfo.version;
      this.app.deltaTime = new Date().getTime() - this.app.time;
      if (appInfo.releaseMode) {
        this.app.releaseMode = appInfo.releaseMode;
      }
    },
    initSiteInfo(siteInfo: SiteInfo) {
      //@ts-ignore
      if (this.isComm) {
        if (siteInfo.logo) {
          siteInfo.logo = `api/basic/file/download?key=${siteInfo.logo}`;
        }
        if (siteInfo.loginLogo) {
          siteInfo.loginLogo = `api/basic/file/download?key=${siteInfo.loginLogo}`;
        }
      }
      this.siteInfo = merge({}, defaultSiteInfo, siteInfo);

      if (this.siteInfo.logo) {
        updatePreferences({
          logo: {
            source: this.siteInfo.logo,
          },
        });
      }
      if (this.siteInfo.title) {
        updatePreferences({
          app: {
            name: this.siteInfo.title,
          },
        });
        useTitle(this.siteInfo.title);
      }
    },
    getBaseUrl() {
      let url = window.location.href;
      //只要hash前面的部分
      url = url.split("#")[0];
      return url;
    },
    async doBindUrl(key: string = "url") {
      const url = this.installInfo.bindUrl;
      const url2 = this.installInfo.bindUrl2;

      const thisUrl = this.getBaseUrl();
      const form = {
        url,
        url2,
        [key]: thisUrl,
      };
      await basicApi.bindUrl(form);
      await this.loadSysSettings();
    },
    async checkUrlBound() {
      const userStore = useUserStore();
      if (!userStore.isAdmin) {
        return;
      }
      const bindUrl = this.installInfo.bindUrl;
      const bindUrl2 = this.installInfo.bindUrl2;
      if (!bindUrl) {
        //绑定url
        await this.doBindUrl("url");
      } else {
        //检查当前url 是否与绑定的url一致
        const url = window.location.href;
        if (!url.startsWith(bindUrl) && !url.startsWith(bindUrl2)) {
          this.openBindUrlModal();
        }
      }
    },

    openBindUrlModal(opts: { closable?: boolean } = { closable: false }) {
      const event: any = { ModalRef: null };
      mitter.emit("getModal", event);
      const Modal = event.ModalRef;
      const bindUrl = this.installInfo.bindUrl;
      const bindUrl2 = this.installInfo.bindUrl2;

      const doBindRequest = async (key: string) => {
        await this.doBindUrl(key);
        if (modalRef) {
          modalRef.destroy();
        }
      };
      const { closable = false } = opts;
      let title = "URL地址未绑定，是否绑定此地址？";
      let okButtonText = "不，回到原来的地址";
      let okButtonDanger = false;
      let forceBack = true;
      if (closable) {
        title = "绑定URL";
        okButtonText = "确定";
        okButtonDanger = false;
        forceBack = false;
      }
      const modalRef: any = Modal.warning({
        title: title,
        width: 600,
        keyboard: false,
        closable,
        content: () => {
          return (
            <div class="p-4">
              <div class="flex items-center justify-between">
                <span>
                  绑定地址1：
                  <a-tag color="green">{bindUrl || "未占用"}</a-tag>
                </span>
                <a-button type="primary" onClick={() => doBindRequest("url")}>
                  绑定当前URL到地址1
                </a-button>
              </div>
              <div class="helper">各类通知里面会以地址1作为URL显示</div>
              <div class="flex items-center justify-between mt-3">
                <span>
                  绑定地址2：
                  <a-tag color="green">{bindUrl2 || "未占用"}</a-tag>
                </span>
                <a-button type="primary" onClick={() => doBindRequest("url2")}>
                  绑定当前URL到地址2
                </a-button>
              </div>
            </div>
          );
        },
        onOk: async () => {
          // await this.doBindUrl();
          if (forceBack) {
            window.location.href = bindUrl;
          }
        },
        okButtonProps: {
          danger: okButtonDanger,
        },
        okText: okButtonText,
        // cancelText: "不，回到原来的地址",
        // onOk: () => {
        //   window.location.href = bindUrl;
        // },
      });
    },
    async loadProductInfo() {
      try {
        const productInfo = await basicApi.getProductInfo();
        merge(this.productInfo, productInfo);
      } catch (e) {
        console.error(e);
      }
    },
    async initOnce() {
      const userStore = useUserStore();
      const token = userStore.getToken;
      if (token) {
        if (!this.allSettingsLoaded) {
          await this.loadSysSettings();
        }
      } else if (!this.inited) {
        await this.loadPublicSettings();
      }
      if (userStore.getToken === token && !this.inited) {
        this.inited = true;
        this.loadProductInfo();
      }
    },
    getSiteId() {
      return this.installInfo?.siteId || "";
    },
  },
});

mitter.on("app.login", async () => {
  try {
    const { loadPreferencesFromAccount } = await import("/@/vben/layouts/widgets/preferences/account-sync");
    await loadPreferencesFromAccount();
  } catch (e) {
    console.error("加载账号偏好设置失败", e);
  }
});
