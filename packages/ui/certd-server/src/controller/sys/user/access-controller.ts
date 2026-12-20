import { AccessService, CrudController, ValidateException } from "@certd/lib-server";
import { ALL, Body, Controller, Inject, Post, Provide, Query } from "@midwayjs/core";
import { ApiTags } from "@midwayjs/swagger";
import { MoreThan } from "typeorm";
import { AuditType } from "../../../modules/sys/enterprise/service/audit-constants.js";

@Provide()
@Controller("/api/sys/user/access")
@ApiTags(["sys-user-access"])
export class SysUserAccessController extends CrudController<AccessService> {
  @Inject()
  service: AccessService;

  getService(): AccessService {
    return this.service;
  }

  getAuditType(): string {
    return AuditType.access.value;
  }

  @Post("/page", { description: "sys:settings:view", summary: "查询用户授权列表" })
  async page(@Body(ALL) body: any) {
    const sourceQuery = body?.query ?? {};
    const query: Record<string, any> = {};
    const userIdValue = sourceQuery.userId;
    if (userIdValue == null || userIdValue === "") {
      query.userId = MoreThan(0);
    } else {
      const userId = Number(userIdValue);
      if (!Number.isSafeInteger(userId) || userId <= 0) {
        throw new ValidateException("用户ID必须为正整数");
      }
      query.userId = userId;
    }
    if (sourceQuery.type) {
      query.type = sourceQuery.type;
    }

    const name = String(sourceQuery.name ?? "").trim();
    const result = await this.service.page({
      query,
      page: body?.page,
      sort: body?.sort,
      buildQuery: builder => {
        if (name) {
          builder.andWhere("name like :name", { name: `%${name}%` });
        }
      },
    });
    const records = result.records.map(item => ({
      id: item.id,
      userId: item.userId,
      name: item.name,
      type: item.type,
      subtype: item.subtype,
      projectId: item.projectId,
      createTime: item.createTime,
    }));
    return this.ok({ ...result, records });
  }

  @Post("/delete", { description: "sys:settings:edit", summary: "删除用户授权" })
  async delete(@Query("id") id: number) {
    const accessId = Number(id);
    if (!Number.isSafeInteger(accessId) || accessId <= 0) {
      throw new ValidateException("用户授权不存在");
    }
    const access = await this.service.info(accessId);
    if (!access || !Number.isSafeInteger(access.userId) || access.userId <= 0) {
      throw new ValidateException("用户授权不存在");
    }
    await this.service.delete([accessId], { userId: access.userId });
    await this.auditLog({ content: `管理员删除了用户授权(ID:${accessId})` });
    return this.ok();
  }
}
