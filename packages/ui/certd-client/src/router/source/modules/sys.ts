import { useSettingStore } from "/@/store/settings";
import { useUserStore } from "/@/store/user";

function isInviteLevelEnabled() {
  const settingStore = useSettingStore();
  const levelEnabled = settingStore.inviteSetting?.levelEnabled;
  return settingStore.isComm && levelEnabled === true;
}

export const sysResources = [
  {
    title: "certd.navigation.sysResources.sysRoot",
    name: "SysRoot",
    path: "/sys",
    redirect: "/sys/settings",
    meta: {
      icon: "ion:settings-outline",
      permission: "sys:settings:view",
      order: 10,
      auth: true,
    },
    children: [
      {
        title: "certd.navigation.sysResources.sysConsole",
        name: "SysConsole",
        path: "/sys/console",
        component: "/sys/console/index.vue",
        meta: {
          show: () => {
            const settingStore = useSettingStore();
            return settingStore.isComm;
          },
          icon: "ion:speedometer-outline",
          permission: "sys:auth:user:view",
          auth: true,
        },
      },

      {
        title: "certd.navigation.sysResources.sysSettings",
        name: "SysSettings",
        path: "/sys/settings",
        component: "/sys/settings/index.vue",
        meta: {
          icon: "ion:settings-outline",
          permission: "sys:settings:view",
          auth: true,
        },
      },
      {
        title: "certd.navigation.sysResources.securityMonitor",
        name: "SecurityMonitor",
        path: "/sys/security/monitor",
        component: "/sys/security/index.vue",
        meta: {
          show: () => useUserStore().isAdmin,
          icon: "ion:shield-checkmark-outline",
          permission: "sys:settings:view",
          auth: true,
          keepAlive: true,
        },
      },
      {
        title: "certd.navigation.sysResources.projectManager",
        name: "ProjectManager",
        path: "/sys/enterprise/project",
        component: "/sys/enterprise/project/index.vue",
        meta: {
          show: true,
          auth: true,
          icon: "ion:apps",
          permission: "sys:settings:edit",
          keepAlive: true,
        },
      },
      {
        title: "certd.navigation.sysResources.projectDetail",
        name: "ProjectDetail",
        path: "/sys/enterprise/project/detail",
        component: "/sys/enterprise/project/detail/index.vue",
        meta: {
          isMenu: false,
          show: true,
          auth: true,
          icon: "ion:apps",
          permission: "sys:settings:edit",
        },
      },
      {
        title: "certd.navigation.sysResources.cnameSetting",
        name: "CnameSetting",
        path: "/sys/cname/provider",
        component: "/sys/cname/provider/index.vue",
        meta: {
          icon: "ion:earth-outline",
          permission: "sys:settings:view",
          keepAlive: true,
          auth: true,
        },
      },
      {
        title: "certd.navigation.sysResources.emailSetting",
        name: "EmailSetting",
        path: "/sys/settings/email",
        component: "/sys/settings/email/index.vue",
        meta: {
          permission: "sys:settings:view",
          icon: "ion:mail-outline",
          auth: true,
        },
      },
      {
        title: "certd.navigation.sysResources.siteSetting",
        name: "SiteSetting",
        path: "/sys/site",
        component: "/sys/site/index.vue",
        meta: {
          show: () => {
            const settingStore = useSettingStore();
            return settingStore.isComm;
          },
          auth: true,
          icon: "ion:document-text-outline",
          permission: "sys:settings:view",
        },
      },
      {
        title: "certd.navigation.sysResources.headerMenus",
        name: "SettingsHeaderMenus",
        path: "/sys/settings/header-menus",
        component: "/sys/settings/header-menus/index.vue",
        meta: {
          show: () => {
            const settingStore = useSettingStore();
            return settingStore.isComm;
          },
          auth: true,
          icon: "ion:menu",
          permission: "sys:settings:view",
          keepAlive: true,
        },
      },
      {
        title: "certd.navigation.sysResources.sysAccess",
        name: "SysAccessManager",
        path: "/sys/access",
        component: "/sys/access/index.vue",
        meta: {
          show: () => {
            const settingStore = useSettingStore();
            return settingStore.isComm;
          },
          auth: true,
          icon: "ion:disc-outline",
          permission: "sys:settings:view",
          keepAlive: true,
        },
      },
      {
        title: "certd.navigation.sysResources.sysPlugin",
        name: "SysPlugin",
        path: "/sys/plugin",
        component: "/sys/plugin/index.vue",
        meta: {
          icon: "ion:extension-puzzle-outline",
          permission: "sys:settings:view",
          keepAlive: true,
          auth: true,
        },
      },
      {
        title: "certd.navigation.sysResources.sysPluginConfig",
        name: "SysPluginConfig",
        path: "/sys/plugin/config",
        component: "/sys/plugin/config-common.vue",
        meta: {
          show: () => {
            const settingStore = useSettingStore();
            return settingStore.isComm;
          },
          icon: "ion:extension-puzzle",
          permission: "sys:settings:view",
          auth: true,
        },
      },
      {
        title: "certd.navigation.sysResources.accountBind",
        name: "AccountBind",
        path: "/sys/account",
        component: "/sys/account/index.vue",
        meta: {
          icon: "ion:golf-outline",
          permission: "sys:settings:view",
          keepAlive: true,
          auth: true,
        },
      },
      {
        title: "certd.navigation.sysResources.permissionManager",
        name: "PermissionManager",
        path: "/sys/authority/permission",
        component: "/sys/authority/permission/index.vue",
        meta: {
          icon: "ion:list-outline",
          permission: "sys:auth:per:view",
          keepAlive: true,
          auth: true,
        },
      },
      {
        title: "certd.navigation.sysResources.roleManager",
        name: "RoleManager",
        path: "/sys/authority/role",
        component: "/sys/authority/role/index.vue",
        meta: {
          icon: "ion:people-outline",
          permission: "sys:auth:role:view",
          keepAlive: true,
          auth: true,
        },
      },
      {
        title: "certd.navigation.sysResources.userManager",
        name: "UserManager",
        path: "/sys/authority/user",
        component: "/sys/authority/user/index.vue",
        meta: {
          icon: "ion:person-outline",
          permission: "sys:auth:user:view",
          keepAlive: true,
          auth: true,
        },
      },
      {
        title: "certd.navigation.sysResources.registerInviteManager",
        name: "SysRegisterInviteManager",
        path: "/sys/register-invite",
        component: "/sys/register-invite/index.vue",
        meta: {
          show: () => useUserStore().isAdmin,
          icon: "ion:link-outline",
          permission: "sys:settings:view",
          auth: true,
          keepAlive: true,
        },
      },
      {
        title: "certd.navigation.sysResources.dbBackup",
        name: "SysBackupRestore",
        path: "/sys/backup",
        component: "/sys/backup/index.vue",
        meta: {
          icon: "ion:archive-outline",
          permission: "sys:settings:view",
          auth: true,
        },
      },
      {
        title: "certd.navigation.sysResources.localCa",
        name: "SysLocalCaManager",
        path: "/sys/local-ca",
        component: "/sys/local-ca/index.vue",
        meta: {
          show: () => useUserStore().isAdmin,
          icon: "ph:certificate",
          permission: "sys:auth:user:view",
          auth: true,
          keepAlive: true,
        },
      },
      {
        title: "certd.navigation.sysResources.userDataManager",
        name: "UserDataManager",
        path: "/sys/user",
        redirect: "/sys/user/pipeline",
        meta: {
          icon: "ion:folder-open-outline",
          permission: "sys:settings:view",
          keepAlive: true,
          auth: true,
        },
        children: [
          {
            title: "certd.navigation.sysResources.pipelineManager",
            name: "SysPipelineManager",
            path: "/sys/user/pipeline",
            component: "/sys/pipeline/index.vue",
            meta: {
              icon: "ion:analytics-sharp",
              permission: "sys:settings:view",
              keepAlive: true,
              auth: true,
            },
          },
          {
            title: "certd.navigation.sysResources.userAccessManager",
            name: "SysUserAccessManager",
            path: "/sys/user/access",
            component: "/sys/user-access/index.vue",
            meta: {
              icon: "ion:key-outline",
              permission: "sys:settings:view",
              keepAlive: true,
              auth: true,
            },
          },
          {
            title: "certd.navigation.sysResources.siteMonitorManager",
            name: "SysSiteMonitorManager",
            path: "/sys/user/monitor/site",
            component: "/sys/monitor/site/index.vue",
            meta: {
              icon: "ion:videocam-outline",
              permission: "sys:settings:view",
              keepAlive: true,
              auth: true,
            },
          },
        ],
      },
      {
        title: "certd.navigation.sysResources.suiteManager",
        name: "SuiteManager",
        path: "/sys/suite",
        redirect: "/sys/suite/setting",
        meta: {
          icon: "ion:cart-outline",
          permission: "sys:settings:edit",
          show: () => {
            const settingStore = useSettingStore();
            return settingStore.isComm;
          },
          keepAlive: true,
          auth: true,
        },
        children: [
          {
            title: "certd.navigation.sysResources.suiteSetting",
            name: "SuiteSetting",
            path: "/sys/suite/setting",
            component: "/sys/suite/setting/index.vue",
            meta: {
              show: () => {
                const settingStore = useSettingStore();
                return settingStore.isComm;
              },
              icon: "ion:cart",
              permission: "sys:settings:edit",
              auth: true,
            },
          },
          {
            title: "certd.navigation.sysResources.orderManager",
            name: "OrderManager",
            path: "/sys/suite/trade",
            component: "/sys/suite/trade/index.vue",
            meta: {
              show: () => {
                const settingStore = useSettingStore();
                return settingStore.isComm;
              },
              icon: "ion:bag-check",
              permission: "sys:settings:edit",
              keepAlive: false,
              auth: true,
            },
          },
          {
            title: "certd.navigation.sysResources.userSuites",
            name: "UserSuites",
            path: "/sys/suite/user-suite",
            component: "/sys/suite/user-suite/index.vue",
            meta: {
              show: () => {
                const settingStore = useSettingStore();
                return settingStore.isComm;
              },
              icon: "ion:gift-outline",
              auth: true,
              keepAlive: true,
            },
          },
          {
            title: "certd.navigation.sysResources.balanceManager",
            name: "SysWallet",
            path: "/sys/suite/wallet",
            component: "/sys/suite/wallet/index.vue",
            meta: {
              show: () => {
                const settingStore = useSettingStore();
                return settingStore.isComm;
              },
              icon: "ion:wallet-outline",
              permission: "sys:settings:edit",
              auth: true,
              keepAlive: true,
            },
          },
          {
            title: "certd.navigation.sysResources.balanceLog",
            name: "SysWalletLog",
            path: "/sys/suite/wallet-log",
            component: "/sys/suite/wallet/log/index.vue",
            meta: {
              isMenu: false,
              permission: "sys:settings:view",
              auth: true,
              keepAlive: false,
            },
          },
          {
            title: "certd.navigation.sysResources.inviteCommissionSetting",
            name: "SysInviteCommissionSetting",
            path: "/sys/suite/invite/setting",
            component: "/sys/suite/invite/setting.vue",
            meta: {
              show: () => {
                const settingStore = useSettingStore();
                return settingStore.isComm;
              },
              icon: "ion:gift-outline",
              permission: "sys:settings:edit",
              auth: true,
              keepAlive: true,
            },
          },
          {
            title: "certd.navigation.sysResources.inviteLevel",
            name: "SysInviteLevel",
            path: "/sys/suite/invite/level",
            component: "/sys/suite/invite/level.vue",
            meta: {
              show: () => {
                return isInviteLevelEnabled();
              },
              icon: "ion:ribbon-outline",
              permission: "sys:settings:edit",
              auth: true,
              keepAlive: true,
            },
          },
          {
            title: "certd.navigation.sysResources.inviteUserLevel",
            name: "SysInviteUserLevel",
            path: "/sys/suite/invite/user-level",
            component: "/sys/suite/invite/user-level.vue",
            meta: {
              show: () => {
                return isInviteLevelEnabled();
              },
              icon: "ion:people-outline",
              permission: "sys:settings:edit",
              auth: true,
              keepAlive: true,
            },
          },
          {
            title: "certd.navigation.sysResources.inviteWithdraw",
            name: "SysInviteWithdraw",
            path: "/sys/suite/invite/withdraw",
            component: "/sys/suite/invite/withdraw.vue",
            meta: {
              show: () => {
                const settingStore = useSettingStore();
                return settingStore.isComm;
              },
              icon: "ion:cash-outline",
              permission: "sys:settings:edit",
              auth: true,
              keepAlive: true,
            },
          },
          {
            title: "certd.navigation.sysResources.activationCodeManager",
            name: "SysProductActivationCode",
            path: "/sys/suite/activation-code",
            component: "/sys/suite/activation-code/index.vue",
            meta: {
              show: () => {
                const settingStore = useSettingStore();
                return settingStore.isComm;
              },
              icon: "ion:key-outline",
              permission: "sys:settings:edit",
              auth: true,
              keepAlive: true,
            },
          },
        ],
      },
      {
        title: "certd.navigation.sysResources.auditLog",
        name: "SysAuditLog",
        path: "/sys/enterprise/audit",
        component: "/sys/enterprise/audit/index.vue",
        meta: {
          icon: "ion:document-text-outline",
          keepAlive: true,
          auth: true,
          isMenu: true,
          show: () => {
            const settingStore = useSettingStore();
            return settingStore.isPlus;
          },
        },
      },
      {
        title: "certd.navigation.sysResources.netTest",
        name: "NetTest",
        path: "/sys/nettest",
        component: "/sys/nettest/index.vue",
        meta: {
          icon: "ion:build-outline",
          auth: true,
          keepAlive: true,
        },
      },
    ],
  },
];

export default sysResources;
