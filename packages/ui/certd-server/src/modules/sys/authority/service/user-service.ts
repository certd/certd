import { Inject, Provide, Scope, ScopeEnum } from "@midwayjs/core";
import { InjectEntityModel } from "@midwayjs/typeorm";
import { EntityManager, In, MoreThan, Not, Repository } from "typeorm";
import { UserEntity } from "../entity/user.js";
import * as _ from "lodash-es";
import { BaseService, CommonException, Constants, FileService, SysInstallInfo, SysSettingsService } from "@certd/lib-server";
import type { PageReq } from "@certd/lib-server";
import { RoleService } from "./role-service.js";
import { PermissionService } from "./permission-service.js";
import { UserRoleService } from "./user-role-service.js";
import { UserRoleEntity } from "../entity/user-role.js";
import bcrypt from "bcryptjs";
import { RandomUtil } from "../../../../utils/random.js";
import dayjs from "dayjs";
import { DbAdapter } from "../../../db/index.js";
import { simpleNanoId, utils } from "@certd/basic";
import { OauthBoundService } from "../../../login/service/oauth-bound-service.js";

export type RegisterType = "username" | "mobile" | "email";
export type ForgotPasswordType = "mobile" | "email";

export const AdminRoleId = 1;

export function buildUserContactConflictWhere(value: string, userId: number) {
  const contact = value?.trim();
  return [
    { username: contact, id: Not(userId) },
    { mobile: contact, id: Not(userId) },
    { email: contact, id: Not(userId) },
  ];
}
/**
 * 系统用户
 */
@Provide()
@Scope(ScopeEnum.Request, { allowDowngrade: true })
export class UserService extends BaseService<UserEntity> {
  @InjectEntityModel(UserEntity)
  repository: Repository<UserEntity>;
  @Inject()
  roleService: RoleService;
  @Inject()
  permissionService: PermissionService;
  @Inject()
  userRoleService: UserRoleService;

  @Inject()
  sysSettingsService: SysSettingsService;

  @Inject()
  fileService: FileService;
  @Inject()
  dbAdapter: DbAdapter;

  @Inject()
  oauthBoundService: OauthBoundService;

  //@ts-ignore
  getRepository() {
    return this.repository;
  }

  async page(pageReq: PageReq<UserEntity> & { query?: { roleId?: number } }) {
    const { roleId, ...query } = pageReq.query ?? {};
    if (roleId == null) {
      return super.page(pageReq);
    }
    if (!Number.isSafeInteger(roleId) || roleId <= 0) {
      throw new CommonException("角色 ID 必须为正整数");
    }

    return super.page({
      ...pageReq,
      query,
      buildQuery: qb => {
        pageReq.buildQuery?.(qb);
        const userRole = qb
          .subQuery()
          .select("1")
          .from(UserRoleEntity, "userRole")
          .where("userRole.userId = main.id")
          .andWhere("userRole.roleId = :roleId");
        qb.andWhere(`EXISTS ${userRole.getQuery()}`, { roleId });
      },
    });
  }

  /**
   * 获得个人信息
   */
  async mine(userId: number) {
    const info = await this.repository.findOne({
      where: {
        id: userId,
      },
    });
    delete info.password;
    return info;
  }

  /**
   * 新增
   * @param param
   */
  async add(param) {
    const exists = await this.repository.findOne({
      where: {
        username: param.username,
      },
    });
    if (!_.isEmpty(exists)) {
      throw new CommonException("用户名已经存在");
    }
    const plainPassword = param.password ?? RandomUtil.randomStr(6);
    param.passwordVersion = 2;
    param.password = await this.genPassword(plainPassword, param.passwordVersion); // 默认密码  建议未改密码不能登陆

    if (param.avatar) {
      param.avatar = await this.fileService.saveFile(0, param.avatar, "public");
    }

    await super.add(param);
    //添加角色
    if (param.roles && param.roles.length > 0) {
      await this.roleService.addRoles(param.id, param.roles);
    }
    return param.id;
  }

  /**
   * 修改
   * @param param 数据
   */
  async update(param) {
    if (param.id == null) {
      throw new CommonException("id不能为空");
    }
    const userInfo = await this.repository.findOne({
      where: { id: param.id },
    });
    if (!userInfo) {
      throw new CommonException("用户不存在");
    }

    if (param.username) {
      const username = param.username;
      const id = param.id;
      const old = await this.findOne([
        { username: username, id: Not(id) },
        { mobile: username, id: Not(id) },
        { email: username, id: Not(id) },
      ]);
      if (old != null) {
        throw new CommonException("用户名已被占用");
      }
    }
    if (!_.isEmpty(param.password)) {
      param.passwordVersion = 2;
      param.password = await this.genPassword(param.password, param.passwordVersion);
    } else {
      delete param.password;
    }

    if (param.avatar) {
      param.avatar = await this.fileService.saveFile(userInfo.id, param.avatar, "public");
    }
    await super.update(param);
    await this.roleService.updateRoles(param.id, param.roles);
  }

  private async genPassword(rawPassword: any, passwordVersion: number) {
    if (passwordVersion == null || passwordVersion <= 1) {
      return utils.hash.md5(rawPassword);
    }
    const salt = bcrypt.genSaltSync(10);
    const plainPassword = await this.buildPlainPassword(rawPassword);
    return bcrypt.hashSync(plainPassword, salt);
  }

  async findOne(param: Record<string, any>) {
    return this.repository.findOne({
      where: param,
    });
  }

  async checkPassword(rawPassword: any, hashPassword: any, passwordVersion: number) {
    if (passwordVersion == null || passwordVersion <= 1) {
      return (await this.genPassword(rawPassword, passwordVersion)) === hashPassword;
    }
    const plainPassword = await this.buildPlainPassword(rawPassword);
    return bcrypt.compareSync(plainPassword, hashPassword);
  }

  async buildPlainPassword(rawPassword: string) {
    const setting: SysInstallInfo = await this.sysSettingsService.getSetting(SysInstallInfo);
    if (!setting.siteId) {
      throw new CommonException("站点ID还未初始化");
    }
    const prefixSiteId = setting.siteId.substring(1, 5);
    return rawPassword + prefixSiteId;
  }

  /**
   * 获取用户的菜单资源列表
   * @param id
   */
  async getUserPermissions(id: any) {
    const roleIds = await this.roleService.getRoleIdsByUserId(id);
    return await this.roleService.getPermissionByRoleIds(roleIds);
  }

  async register(type: string, user: UserEntity, withTx?: (tx: EntityManager) => Promise<void>) {
    // if (!user.password) {
    //   user.password = simpleNanoId();
    // }

    if (user.username) {
      const username = user.username;
      const old = await this.findOne([{ username: username }, { mobile: username }, { email: username }]);
      if (old != null) {
        throw new CommonException("用户名已被注册");
      }
    }

    if (user.mobile) {
      const mobile = user.mobile;

      user.nickName = user.username || mobile.substring(0, 3) + "****" + mobile.substring(7);
      const old = await this.findOne([{ username: mobile }, { mobile: mobile }, { email: mobile }]);
      if (old != null) {
        throw new CommonException("手机号已被注册");
      }
    }
    if (user.email) {
      const email = user.email;
      const old = await this.findOne([{ username: email }, { mobile: email }, { email: email }]);
      if (old != null) {
        throw new CommonException("邮箱已被注册");
      }
    }

    if (!user.username) {
      user.username = "user_" + simpleNanoId();
    }

    let newUser: UserEntity = UserEntity.of({
      username: user.username,
      password: user.password,
      email: user.email || "",
      mobile: user.mobile || "",
      nickName: user.nickName || user.username,
      avatar: user.avatar || "",
      phoneCode: user.phoneCode || "86",
      status: 1,
      passwordVersion: 2,
    });
    if (!newUser.password) {
      newUser.password = "changeme";
    } else {
      newUser.password = await this.genPassword(newUser.password, newUser.passwordVersion);
    }

    await this.transaction(async txManager => {
      newUser = await txManager.save(newUser);
      user.id = newUser.id;
      const userRole: UserRoleEntity = UserRoleEntity.of(newUser.id, Constants.role.defaultUser);
      await txManager.save(userRole);

      if (withTx) {
        await withTx(txManager);
      }
    });

    delete newUser.password;

    utils.mitter.emit("register", { userId: newUser.id });

    return newUser;
  }

  async forgotPassword(data: { type: ForgotPasswordType; input?: string; phoneCode?: string; validateCode: string; password: string; confirmPassword: string }) {
    if (!data.type) {
      throw new CommonException("找回类型不能为空");
    }
    if (data.password !== data.confirmPassword) {
      throw new CommonException("两次输入的密码不一致");
    }
    const where: any = {
      [data.type]: data.input,
    };
    if (data.type === "mobile") {
      where.phoneCode = data.phoneCode ?? "86";
    }
    const user = await this.findOne(where);
    if (!user) {
      throw new CommonException("用户不存在");
      // return;
    }
    await this.resetPassword(user.id, data.password);
    return user;
  }

  async getByUsername(username: any) {
    return await this.findOne({ username });
  }

  async changePassword(userId: any, form: any) {
    const user = await this.info(userId);
    const passwordChecked = await this.checkPassword(form.password, user.password, user.passwordVersion);
    if (!passwordChecked) {
      throw new CommonException("原密码错误");
    }
    const param = {
      id: userId,
      password: form.newPassword,
    };

    await this.update(param);
  }

  async initPassword(userId: any, form: any) {
    const user = await this.info(userId);
    if (user.password !== "changeme") {
      throw new CommonException("当前账号已设置密码");
    }
    if (!form.newPassword) {
      throw new CommonException("新密码不能为空");
    }
    if (form.newPassword !== form.confirmNewPassword) {
      throw new CommonException("两次输入的密码不一致");
    }
    await this.update({
      id: userId,
      password: form.newPassword,
    });
  }

  async resetPassword(userId: any, newPasswd: string) {
    if (!userId) {
      throw new CommonException("userId不能为空");
    }
    const param = {
      id: userId,
      password: newPasswd,
    };
    await this.update(param);
  }

  //@ts-ignore
  async delete(ids: any) {
    if (typeof ids === "string") {
      ids = ids.split(",");
      ids = ids.map(id => parseInt(id));
    }
    if (ids.length === 0) {
      return;
    }
    if (ids.includes(1)) {
      throw new CommonException("不能删除管理员");
    }
    await super.delete(ids);
    await this.oauthBoundService.deleteWhere({
      userId: In(ids),
    });
  }

  async isAdmin(userId: any) {
    if (!userId) {
      throw new CommonException("userId不能为空");
    }
    const userRoles = await this.userRoleService.find({
      where: {
        userId,
      },
    });
    const roleIds = userRoles.map(item => item.roleId);
    if (roleIds.includes(AdminRoleId)) {
      return true;
    }
  }

  async updateStatus(id: number, status: number) {
    if (!id) {
      throw new CommonException("userId不能为空");
    }
    await this.repository.update(id, {
      status,
    });
  }

  async count(param: { userId?: any } = {}) {
    const count = await this.repository.count({
      where: {
        id: param.userId,
      },
    });
    return count;
  }

  async registerCountPerDay(param: { days: number } = { days: 7 }) {
    const todayEnd = dayjs().endOf("day");
    const result = await this.getRepository()
      .createQueryBuilder("main")
      .select(`${this.dbAdapter.date("main.createTime")}  AS date`) // 将UNIX时间戳转换为日期
      .addSelect("COUNT(1) AS count")
      .where({
        // 0点
        createTime: MoreThan(todayEnd.add(-param.days, "day").toDate()),
      })
      .groupBy("date")
      .getRawMany();

    return result;
  }

  async getAdmins() {
    const admins = await this.userRoleService.find({
      where: {
        roleId: AdminRoleId,
      },
    });

    const userIds = admins.map(item => item.userId);
    return await this.repository.find({
      where: {
        id: In(userIds),
        status: 1,
      },
      order: {
        updateTime: "DESC",
      },
    });
  }

  async updateProfile(userId: any, body: any) {
    await this.update({
      id: userId,
      ...body,
    });
  }

  async verifyIdentity(userId: number, body: { identityType: "password" | "email" | "mobile"; identityPassword?: string; identityValidateCode?: string }, codeService: any) {
    const user = await this.info(userId);
    if (body.identityType === "password") {
      const passwordChecked = await this.checkPassword(body.identityPassword, user.password, user.passwordVersion);
      if (!passwordChecked) {
        throw new CommonException("密码错误");
      }
      return;
    }
    if (body.identityType === "email") {
      if (!user.email) {
        throw new CommonException("当前账号未绑定邮箱");
      }
      codeService.checkEmailCode({
        email: user.email,
        validateCode: body.identityValidateCode,
        verificationType: "contactIdentity",
        throwError: true,
      });
      return;
    }
    if (body.identityType === "mobile") {
      if (!user.mobile) {
        throw new CommonException("当前账号未绑定手机号");
      }
      await codeService.checkSmsCode({
        mobile: user.mobile,
        phoneCode: user.phoneCode || "86",
        smsCode: body.identityValidateCode,
        verificationType: "contactIdentity",
        throwError: true,
      });
      return;
    }
    throw new CommonException("不支持的验证方式");
  }

  checkContactIdentityValidation(userId: number, validationCode: string, codeService: any) {
    const validationValue = codeService.consumeValidationValue(validationCode, value => value.type === "contactIdentity" && value.userId === userId);
    if (!validationValue) {
      throw new CommonException("请先验证本人操作");
    }
  }

  async updateMobile(userId: number, body: { phoneCode?: string; mobile: string }) {
    const mobile = body.mobile?.trim();
    if (!mobile) {
      throw new CommonException("手机号不能为空");
    }
    const old = await this.findOne(buildUserContactConflictWhere(mobile, userId));
    if (old != null) {
      throw new CommonException("手机号已被占用");
    }
    await this.repository.update(userId, {
      phoneCode: body.phoneCode || "86",
      mobile,
    });
  }

  async updateEmail(userId: number, body: { email: string }) {
    const email = body.email?.trim();
    if (!email) {
      throw new CommonException("邮箱不能为空");
    }
    const old = await this.findOne(buildUserContactConflictWhere(email, userId));
    if (old != null) {
      throw new CommonException("邮箱已被占用");
    }
    await this.repository.update(userId, {
      email,
    });
  }

  async getAllUserIds() {
    const users = await this.repository.find({
      select: ["id"],
      where: {
        status: 1,
      },
    });
    return users.map(item => item.id);
  }
}
