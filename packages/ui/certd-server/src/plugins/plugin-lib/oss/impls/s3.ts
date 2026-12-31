import { BaseOssClient, OssFileItem } from "../api.js";
import { S3Access } from "../../s3/access.js";
import fs from "fs";
import dayjs from "dayjs";
import { pipeline } from "node:stream/promises";

export default class S3OssClientImpl extends BaseOssClient<S3Access> {
  client!: any;
  join(...strs: string[]) {
    // S3对象Key不是文件系统路径：只清理组件拼接边界的前导 / 与 ./，保留组件内部的 .、// 语义，拒绝 .. 防止越界或误操作其他Key
    const normalizedParts = strs
      .filter(item => item !== undefined && item !== null && String(item) !== "")
      .map(item => this.normalizeJoinPart(String(item)))
      .filter(item => item !== "");
    if (!normalizedParts.length) {
      return "";
    }
    let key = normalizedParts[0];
    for (let index = 1; index < normalizedParts.length; index++) {
      const part = normalizedParts[index];
      if (key.endsWith("/")) {
        key += part;
      } else {
        key += "/" + part;
      }
    }
    this.assertValidKey(key);
    return key;
  }

  private assertValidKey(key: string) {
    const segments = key.replaceAll("\\", "/").split("/");
    if (segments.includes("..")) {
      throw new Error("S3对象Key不允许包含..路径");
    }
  }

  private normalizeJoinPart(part: string) {
    let normalized = part.replaceAll("\\", "/");
    while (normalized.startsWith("./") || normalized.startsWith("/")) {
      if (normalized.startsWith("./")) {
        normalized = normalized.slice(2);
      } else {
        normalized = normalized.slice(1);
      }
    }
    if (normalized === ".") {
      return "";
    }
    // 组件尾部的连续/属于拼接边界，统一保留一个；组件内部的//原样保留
    if (normalized.endsWith("//")) {
      normalized = normalized.replace(/\/+$/, "/");
    }
    return normalized;
  }

  async init() {
    // import { S3Client } from "@aws-sdk/client-s3";
    //@ts-ignore
    const { S3Client } = await this.access.importRuntime("@aws-sdk/client-s3");
    this.client = new S3Client({
      forcePathStyle: true,
      //@ts-ignore
      s3ForcePathStyle: true,
      credentials: {
        accessKeyId: this.access.accessKeyId, // 默认 MinIO 访问密钥
        secretAccessKey: this.access.secretAccessKey, // 默认 MinIO 秘密密钥
      },
      region: "us-east-1",
      endpoint: this.access.endpoint,
    });
  }

  async download(filePath: string, savePath: string): Promise<void> {
    // @ts-ignore
    const { GetObjectCommand } = await this.access.importRuntime("@aws-sdk/client-s3");
    const key = this.join(this.rootDir, filePath);
    const params = {
      Bucket: this.access.bucket, // The name of the bucket. For example, 'sample_bucket_101'.
      Key: key, // The name of the object. For example, 'sample_upload.txt'.
    };
    const res = await this.client.send(new GetObjectCommand({ ...params }));
    const fileContent = fs.createWriteStream(savePath, { mode: 0o600 });
    await pipeline(res.Body, fileContent);

    this.logger.info(`文件下载成功: ${savePath}`);
  }

  async listDir(dir: string): Promise<OssFileItem[]> {
    // @ts-ignore
    const { ListObjectsCommand } = await this.access.importRuntime("@aws-sdk/client-s3");
    const dirKey = this.join(this.rootDir, dir);
    const params = {
      Bucket: this.access.bucket, // The name of the bucket. For example, 'sample_bucket_101'.
      Prefix: dirKey, // The name of the object. For example, 'sample_upload.txt'.
    };
    const files: OssFileItem[] = [];
    let marker: string | undefined;
    do {
      const pageParams = marker ? { ...params, Marker: marker } : params;
      const res = await this.client.send(new ListObjectsCommand(pageParams));
      const contents = res.Contents ?? [];
      for (const item of contents) {
        files.push({ path: item.Key, size: item.Size, lastModified: dayjs(item.LastModified).valueOf() });
      }
      if (!res.IsTruncated) {
        break;
      }
      const nextMarker = res.NextMarker ?? contents.at(-1)?.Key;
      if (!nextMarker || nextMarker === marker) {
        throw new Error("S3 未返回有效的列表分页标记");
      }
      marker = nextMarker;
    } while (true);
    return files;
  }
  async upload(filePath: string, fileContent: Buffer | string) {
    // @ts-ignore
    const { PutObjectCommand } = await this.access.importRuntime("@aws-sdk/client-s3");
    const key = this.join(this.rootDir, filePath);
    this.logger.info(`开始上传文件: ${key}`);
    const params = {
      Bucket: this.access.bucket, // The name of the bucket. For example, 'sample_bucket_101'.
      Key: key, // The name of the object. For example, 'sample_upload.txt'.
    };
    if (typeof fileContent === "string") {
      fileContent = fs.createReadStream(fileContent) as any;
    }
    await this.client.send(new PutObjectCommand({ Body: fileContent, ...params }));

    this.logger.info(`文件上传成功: ${filePath}`);
  }

  async remove(filePath: string, opts?: { joinRootDir?: boolean }) {
    if (opts?.joinRootDir !== false) {
      filePath = this.join(this.rootDir, filePath);
    } else {
      this.assertValidKey(filePath);
    }
    const key = filePath;
    // @ts-ignore
    const { DeleteObjectCommand } = await this.access.importRuntime("@aws-sdk/client-s3");
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.access.bucket,
        Key: key,
      })
    );

    this.logger.info(`文件删除成功: ${key}`);
  }
}
