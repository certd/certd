import crypto from "node:crypto";
import { HttpClient, ILogger, utils } from "@certd/basic";
import { QiniuAccess } from "../access.js";
import fs from "fs";

export type QiniuCertInfo = {
  key: string;
  crt: string;
};

export function formatQiniuDate(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

export function generateQiniuV2Auth(opts: {
  accessKey: string;
  secretKey: string;
  method: string;
  url: string;
  body?: any;
  date?: string;
  contentType?: string;
}) {
  const method = opts.method.toUpperCase();
  const url = new URL(opts.url);
  let body: string | undefined;
  if (opts.body != null) {
    body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
  }
  const contentType = body != null ? opts.contentType ?? "application/json" : opts.contentType;
  const xQiniuDate = opts.date ?? formatQiniuDate();
  let data = `${method} ${url.pathname}${url.search}\nHost: ${url.host}`;
  if (contentType) {
    data += `\nContent-Type: ${contentType}`;
  }
  data += `\nX-Qiniu-Date: ${xQiniuDate}\n\n`;
  if (body != null) {
    data += body;
  }
  const sign = crypto.createHmac("sha1", opts.secretKey).update(data).digest("base64").replace(/\+/g, "-").replace(/\//g, "_");
  return {
    authorization: `Qiniu ${opts.accessKey}:${sign}`,
    xQiniuDate,
    body,
    contentType,
  };
}
export class QiniuClient {
  http: HttpClient;
  access: QiniuAccess;
  logger: ILogger;
  constructor(opts: { http: HttpClient; access: QiniuAccess; logger: ILogger }) {
    this.http = opts.http;
    this.access = opts.access;
    this.logger = opts.logger;
  }

  async uploadCert(cert: QiniuCertInfo, certName?: string) {
    const url = "https://api.qiniu.com/sslcert";

    const body = {
      name: certName,
      common_name: "certd",
      pri: cert.key,
      ca: cert.crt,
    };

    const res = await this.doRequest(url, "post", body);

    return res.certID;
  }

  async bindCert(body: { certid: string; domain: string }) {
    const url = "https://api.qiniu.com/cert/bind";
    return await this.doRequest(url, "post", body);
  }

  async getCertBindings() {
    const url = "https://api.qiniu.com/cert/bindings";
    const res = await this.doRequest(url, "get");
    return res;
  }

  async doRequest(url: string, method: string, body?: any) {
    const { generateAccessToken } = await this.access.importRuntime("qiniu/qiniu/util.js");
    const token = generateAccessToken(this.access, url);
    const res = await this.http.request({
      url,
      method: method,
      headers: {
        Authorization: token,
      },
      data: body,
      logRes: false,
    });
    if (res && res.error) {
      if (res.error.includes("domaintype")) {
        throw new Error("请求失败：" + res.error + ",该域名属于CDN域名，请使用部署到七牛云CDN插件");
      }
      throw new Error("请求失败：" + res.error);
    }
    console.log("res", res);
    return res;
  }

  async doRequestV2(url: string, method: string, body?: any) {
    const auth = generateQiniuV2Auth({
      accessKey: this.access.accessKey,
      secretKey: this.access.secretKey,
      method,
      url,
      body,
    });
    const headers: Record<string, string> = {
      Authorization: auth.authorization,
      "X-Qiniu-Date": auth.xQiniuDate,
    };
    if (auth.contentType) {
      headers["Content-Type"] = auth.contentType;
    }
    const config: any = {
      url,
      method: method.toLowerCase(),
      headers,
      data: auth.body,
      logRes: false,
    };
    if (auth.body != null) {
      // 请求体必须与签名内容字节一致，避免 Axios 再次序列化
      config.transformRequest = [(data: any) => data];
    }
    const res = await this.http.request(config);
    if (res && res.error) {
      if (res.error.includes("domaintype")) {
        throw new Error("请求失败：" + res.error + ",该域名属于CDN域名，请使用部署到七牛云CDN插件");
      }
      throw new Error("请求失败：" + res.error);
    }
    return res;
  }

  async uploadFile(bucket: string, key: string, content: Buffer | string) {
    const sdk = await this.access.importRuntime("qiniu");
    const qiniu = sdk.default;
    const mac = new qiniu.auth.digest.Mac(this.access.accessKey, this.access.secretKey);
    const options = {
      scope: bucket,
    };
    const putPolicy = new qiniu.rs.PutPolicy(options);
    const uploadToken = putPolicy.uploadToken(mac);

    const config = new qiniu.conf.Config();
    const formUploader = new qiniu.form_up.FormUploader(config);
    const putExtra = new qiniu.form_up.PutExtra();
    let res: any = {};
    if (typeof content === "string") {
      const readableStream = fs.createReadStream(content);
      res = await formUploader.putStream(uploadToken, key, readableStream, putExtra);
    } else {
      // 文件上传
      res = await formUploader.put(uploadToken, key, content, putExtra);
    }
    const { data, resp } = res;
    if (resp.statusCode === 200) {
      this.logger.info("文件上传成功：" + key);
      return data;
    } else {
      console.log(resp.statusCode);
      throw new Error("上传失败:" + JSON.stringify(resp));
    }
  }

  async removeFile(bucket: string, key: string) {
    const bucketManager = await this.getBucketManager();

    const { resp } = await bucketManager.delete(bucket, key);

    if (resp.statusCode === 200) {
      this.logger.info("文件删除成功：" + key);
      return;
    } else {
      throw new Error("删除失败:" + JSON.stringify(resp));
    }
  }

  async downloadFile(bucket: string, path: string, savePath: string) {
    const bucketManager = await this.getBucketManager();
    const privateBucketDomain = `http://${bucket}.qiniudn.com`;
    const deadline = Math.floor(Date.now() / 1000) + 3600; // 1小时过期
    const privateDownloadUrl = bucketManager.privateDownloadUrl(privateBucketDomain, path, deadline);

    await utils.request.download({
      http: this.http,
      logger: this.logger,
      config: {
        url: privateDownloadUrl,
        method: "get",
      },
      savePath,
    });
  }

  private async getBucketManager() {
    const sdk = await this.access.importRuntime("qiniu");
    const qiniu = sdk.default;
    const mac = new qiniu.auth.digest.Mac(this.access.accessKey, this.access.secretKey);
    const config = new qiniu.conf.Config();
    config.useHttpsDomain = true;
    return new qiniu.rs.BucketManager(mac, config);
  }

  async listDir(bucket: string, path: string) {
    const bucketManager = await this.getBucketManager();
    const items: Array<{ key: string; fsize: number; putTime: number }> = [];
    let marker: string | undefined;
    do {
      const res = await bucketManager.listPrefix(bucket, { prefix: path, limit: 1000, marker });
      if (res.resp.statusCode !== 200) {
        throw new Error(`七牛云列目录失败：${res.resp.statusCode}`);
      }
      items.push(...(res.data.items ?? []));
      const nextMarker = res.data.marker;
      if (!nextMarker) {
        break;
      }
      if (nextMarker === marker) {
        throw new Error("七牛云返回了重复的列表分页标记");
      }
      marker = nextMarker;
    } while (true);
    return { items };
  }
}
