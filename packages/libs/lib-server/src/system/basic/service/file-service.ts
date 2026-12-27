import { Config, Provide, Scope, ScopeEnum } from "@midwayjs/core";
import dayjs from "dayjs";
import path from "path";
import fs from "fs";
import os from "os";
import { cache, logger, utils } from "@certd/basic";
import { NotFoundException, ParamException, PermissionException } from "../../../basic/index.js";

export type UploadFileItem = {
  filename: string;
  tmpFilePath: string;
};
const uploadRootDir = "./data/upload";
const defaultUploadTmpDir = path.join(os.tmpdir(), "certd-upload-files");
export const uploadTmpFileCacheKey = "tmpfile_key_";

function isPathInsideDirectory(directory: string, filePath: string) {
  const relativePath = path.relative(directory, filePath);
  return relativePath !== "" && relativePath !== ".." && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath);
}

function resolveUploadPath(key: string) {
  const uploadRootPath = path.resolve(uploadRootDir);
  const filePath = path.resolve(uploadRootPath, `.${key}`);
  if (!isPathInsideDirectory(uploadRootPath, filePath)) {
    throw new ParamException("参数错误");
  }
  return filePath;
}
/**
 */
@Provide()
@Scope(ScopeEnum.Request, { allowDowngrade: true })
export class FileService {
  @Config("upload.tmpdir")
  uploadTmpDir: string;

  async saveFile(userId: number, tmpCacheKey: any, permission: "public" | "private") {
    if (typeof tmpCacheKey === "string" && tmpCacheKey.startsWith(`/${permission}/`) && !tmpCacheKey.includes("..")) {
      //已经保存过，不需要再次保存
      this.getFile(tmpCacheKey, userId);
      return tmpCacheKey;
    }
    if (typeof tmpCacheKey !== "string" || !tmpCacheKey.startsWith(uploadTmpFileCacheKey)) {
      //只允许服务端生成的上传缓存 key，禁止直接传入文件路径
      throw new ParamException("参数错误");
    }
    const tmpFile: UploadFileItem = cache.get(tmpCacheKey);
    if (!tmpFile) {
      throw new ParamException("文件已过期，请重新上传");
    }
    if (!tmpFile.tmpFilePath) {
      throw new ParamException("参数错误");
    }
    const tmpFilePath = path.resolve(tmpFile.tmpFilePath);
    const resolvedTmpDir = path.resolve(this.uploadTmpDir || defaultUploadTmpDir);
    if (!isPathInsideDirectory(resolvedTmpDir, tmpFilePath)) {
      throw new ParamException("参数错误");
    }
    if (!fs.existsSync(tmpFilePath)) {
      throw new Error("文件不存在,请重新上传");
    }
    const realTmpDir = fs.realpathSync(resolvedTmpDir);
    const realTmpFilePath = fs.realpathSync(tmpFilePath);
    if (!isPathInsideDirectory(realTmpDir, realTmpFilePath)) {
      throw new ParamException("参数错误");
    }
    const fileName = path.basename(String(tmpFile.filename || tmpFilePath).replace(/\\/g, "/")) || "upload";
    const date = dayjs().format("YYYY_MM_DD");
    const random = Math.random().toString(36).substring(7);
    const userIdMd5 = Buffer.from(Buffer.from(userId + "").toString("base64")).toString("hex");
    const key = `/${permission}/${userIdMd5}/${date}/${random}_${fileName}`;
    const savePath = resolveUploadPath(key);
    const parentDir = path.dirname(savePath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
    const realUploadRoot = fs.realpathSync(path.resolve(uploadRootDir));
    const realParentDir = fs.realpathSync(parentDir);
    if (!isPathInsideDirectory(realUploadRoot, realParentDir)) {
      throw new ParamException("参数错误");
    }
    const copyFile = utils.promises.promisify(fs.copyFile);
    await copyFile(realTmpFilePath, savePath, fs.constants.COPYFILE_EXCL);
    try {
      fs.unlinkSync(tmpFilePath);
    } catch (e) {
      logger.error(e);
    }
    cache.delete(tmpCacheKey);

    return key;
  }

  getFile(key: string, userId?: number, allowAnyPrivateUser = false) {
    if (!key) {
      throw new ParamException("参数错误");
    }
    if (key.indexOf("..") >= 0) {
      //安全性判断
      throw new ParamException("参数错误");
    }
    if (!key.startsWith("/")) {
      throw new ParamException("参数错误");
    }
    const keyArr = key.split("/");
    const permission = keyArr[1];
    const userIdMd5 = keyArr[2];
    if (permission !== "public" && !allowAnyPrivateUser) {
      //非公开文件需要验证用户
      const userIdStr = Buffer.from(Buffer.from(userIdMd5, "hex").toString("base64")).toString();
      const userIdInt: number = parseInt(userIdStr, 10);
      if (userId == null || userIdInt !== userId) {
        throw new PermissionException("无访问权限");
      }
    }
    const filePath = resolveUploadPath(key);
    if (!fs.existsSync(filePath)) {
      throw new NotFoundException("文件不存在");
    }
    const realUploadRoot = fs.realpathSync(path.resolve(uploadRootDir));
    const realFilePath = fs.realpathSync(filePath);
    if (!isPathInsideDirectory(realUploadRoot, realFilePath)) {
      throw new ParamException("参数错误");
    }
    return realFilePath;
  }
}
