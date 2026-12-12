import { HttpRequestConfig } from "@certd/basic";
import { AccessInput, BaseAccess, IsAccess } from "@certd/pipeline";

/**
 * PingAP 管理端授权。
 *
 * PingAP 的管理 API 使用两种认证方式：
 * 1. API Token：请求头为 `Authorization: Bearer <token>`；
 * 2. 管理员账号密码：请求头为 `sha256(username:password:timestamp):timestamp`。
 *
 * 这里只负责保存凭据和封装请求，具体证书操作由部署插件调用。
 */
@IsAccess({
  name: "pingap",
  title: "PingAP授权",
  desc: "PingAP 管理端 API 授权，供部署插件创建或更新证书条目",
  icon: "mdi:shield-key-outline",
  i18n: {
    "en-US": {
      title: "PingAP Access",
      desc: "Authorize Certd to manage certificates through the PingAP admin API",
      input: {
        endpoint: {
          title: "PingAP Admin URL",
          helper: "Supports http:// and https://, for example http://127.0.0.1:3018. Include the path prefix if the admin UI is mounted under one.",
        },
        authType: {
          title: "Authentication",
          optionsMapping: {
            token: "API Token",
            password: "Admin username & password",
            none: "None",
          },
        },
        token: {
          title: "API Token",
          helper: "Enter the raw token. PingAP stores `name:sha256(token)` on its admin page.",
        },
        username: {
          title: "Admin username",
        },
        password: {
          title: "Admin password",
        },
        skipSslVerify: {
          title: "Skip TLS verification",
          helper: "Enable when the PingAP admin endpoint uses a self-signed certificate.",
        },
        testRequest: {
          title: "Test connection",
          helper: "Calls /api/basic to verify the URL and credentials.",
        },
      },
    },
  },
})
export class PingapAccess extends BaseAccess {
  @AccessInput({
    title: "PingAP 管理地址",
    helper: "支持 http:// 和 https://，例如 http://127.0.0.1:3018。管理端挂在路径前缀下时请一并填写，例如 https://example.com/pingap",
    required: true,
    component: {
      name: "a-input",
      vModel: "value",
      allowClear: true,
      placeholder: "https://pingap.example.com/pingap",
    },
  })
  endpoint = "";

  @AccessInput({
    title: "认证方式",
    value: "token",
    required: true,
    component: {
      name: "a-select",
      vModel: "value",
      options: [
        { label: "API Token", value: "token" },
        { label: "管理员账号密码", value: "password" },
        { label: "无认证（admin 未配置账号时）", value: "none" },
      ],
    },
  })
  authType = "token";

  @AccessInput({
    title: "API Token",
    helper: "这里填 token 原文；PingAP 插件页 admin →「API Token」中保存的是 名称:sha256(token)",
    required: false,
    encrypt: true,
    component: {
      name: "a-input-password",
      vModel: "value",
      allowClear: true,
    },
    mergeScript: `
      return {
        show: ctx.compute(({ form }) => {
          return !form.access.authType || form.access.authType === 'token'
        })
      }
    `,
  })
  token = "";

  @AccessInput({
    title: "管理员账号",
    required: false,
    component: {
      name: "a-input",
      vModel: "value",
      allowClear: true,
    },
    mergeScript: `
      return {
        show: ctx.compute(({ form }) => {
          return form.access.authType === 'password'
        })
      }
    `,
  })
  username = "";

  @AccessInput({
    title: "管理员密码",
    required: false,
    encrypt: true,
    component: {
      name: "a-input-password",
      vModel: "value",
      allowClear: true,
    },
    mergeScript: `
      return {
        show: ctx.compute(({ form }) => {
          return form.access.authType === 'password'
        })
      }
    `,
  })
  password = "";

  @AccessInput({
    title: "忽略 HTTPS 证书校验",
    helper: "PingAP 管理端使用自签名证书时开启",
    required: false,
    component: {
      name: "a-switch",
      vModel: "checked",
    },
  })
  skipSslVerify = false;

  @AccessInput({
    title: "测试连接",
    component: {
      name: "api-test",
      action: "TestRequest",
    },
    helper: "调用 /api/basic 验证地址和认证是否可用",
  })
  testRequest = true;

  get baseUrl(): string {
    let url = String(this.endpoint || "").trim();
    if (!url) {
      throw new Error("PingAP 管理地址不能为空");
    }
    if (!/^https?:\/\//i.test(url)) {
      url = "http://" + url;
    }
    url = url.replace(/\/+$/, "");
    // 允许用户直接粘贴带 /api 的地址
    if (/\/api$/i.test(url)) {
      url = url.slice(0, -4);
    }
    return url;
  }

  buildAuthorization(): string {
    const authType = this.authType || "token";
    if (authType === "none") {
      return "";
    }
    if (authType === "password") {
      const username = String(this.username || "").trim();
      const password = String(this.password || "");
      if (!username || !password) {
        throw new Error("请填写 PingAP 管理员账号和密码");
      }
      const ts = Math.floor(Date.now() / 1000);
      const digest = this.ctx.utils.hash.sha256(`${username}:${password}:${ts}`);
      return `${digest}:${ts}`;
    }
    const token = String(this.token || "").trim();
    if (!token) {
      throw new Error("请填写 PingAP API Token");
    }
    return `Bearer ${token}`;
  }

  async request(config: HttpRequestConfig): Promise<any> {
    const headers: Record<string, any> = Object.assign({}, config.headers || {});
    const authorization = this.buildAuthorization();
    if (authorization) {
      headers.Authorization = authorization;
    }
    try {
      return await this.ctx.http.request(
        Object.assign({}, config, {
          headers,
          skipSslVerify: this.skipSslVerify === true,
          logRes: false,
          logData: false,
        })
      );
    } catch (e: any) {
      let hint = "";
      if (e.status === 401) {
        hint = "认证失败：请检查 API Token 或管理员账号密码，以及管理端地址是否正确。";
      } else if (e.status === 403) {
        hint = "拒绝访问：当前凭据可能是只读 Token，不能修改配置。";
      } else if (e.status === 404) {
        hint = "接口不存在：请确认管理地址正确，且 PingAP 版本支持 /api/configs 接口（0.14 及以上）。";
      }
      const err = new Error(`${hint}${config.method || "GET"} ${config.url} -> ${e.message}`);
      (err as any).status = e.status;
      (err as any).response = e.response;
      throw err;
    }
  }

  async onTestRequest(): Promise<string> {
    const info = await this.request({
      url: `${this.baseUrl}/api/basic`,
      method: "GET",
    });
    const version = info && info.version ? `，版本 ${info.version}` : "";
    return `连接成功${version}`;
  }

  async listCertificates(): Promise<Record<string, any>> {
    const res = await this.request({
      url: `${this.baseUrl}/api/configs/certificate`,
      method: "GET",
    });
    return res || {};
  }

  async getCertificate(name: string): Promise<Record<string, any> | null> {
    try {
      return await this.request({
        url: `${this.baseUrl}/api/configs/certificate/${encodeURIComponent(name)}`,
        method: "GET",
      });
    } catch (e: any) {
      if (e.status === 404) {
        return null;
      }
      throw e;
    }
  }

  async saveCertificate(name: string, conf: Record<string, any>): Promise<any> {
    return await this.request({
      url: `${this.baseUrl}/api/configs/certificate/${encodeURIComponent(name)}`,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      data: conf,
    });
  }
}

new PingapAccess();
