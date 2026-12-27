import { ALL, Body, Controller, Inject, Post, Provide, Query } from "@midwayjs/core";
import { Constants, CrudController } from "@certd/lib-server";
import { AuthService } from "../../../modules/sys/authority/service/auth-service.js";
import { SiteIpService } from "../../../modules/monitor/service/site-ip-service.js";
import { SiteInfoService } from "../../../modules/monitor/index.js";
import { ApiTags } from "@midwayjs/swagger";
import { AuditType } from "../../../modules/sys/enterprise/service/audit-constants.js";

/**
 */
@Provide()
@Controller("/api/monitor/site/ip")
@ApiTags(["monitor"])
export class SiteInfoController extends CrudController<SiteIpService> {
  @Inject()
  service: SiteIpService;
  @Inject()
  authService: AuthService;
  @Inject()
  siteInfoService: SiteInfoService;

  getService(): SiteIpService {
    return this.service;
  }

  getAuditType(): string {
    return AuditType.siteIp.value;
  }

  @Post("/page", { description: Constants.per.authOnly, summary: "查询站点IP分页列表" })
  async page(@Body(ALL) body: any) {
    const { projectId, userId } = await this.getProjectUserIdRead();
    body.query = body.query ?? {};
    body.query.userId = userId;
    body.query.projectId = projectId;
    const res = await this.service.page({
      query: body.query,
      page: body.page,
      sort: body.sort,
    });
    return this.ok(res);
  }

  @Post("/list", { description: Constants.per.authOnly, summary: "查询站点IP列表" })
  async list(@Body(ALL) body: any) {
    body.query = body.query ?? {};
    const { projectId, userId } = await this.getProjectUserIdRead();
    body.query.userId = userId;
    body.query.projectId = projectId;
    return await super.list(body);
  }

  @Post("/add", { description: Constants.per.authOnly, summary: "添加站点IP" })
  async add(@Body(ALL) bean: any) {
    const { projectId, userId } = await this.getProjectUserIdWrite();
    await this.checkOwner(this.siteInfoService, bean.siteId, "write");
    bean.userId = userId;
    bean.projectId = projectId;
    bean.from = "manual";
    const res = await this.service.add(bean);
    const siteEntity = await this.siteInfoService.info(bean.siteId);
    if (!siteEntity.disabled) {
      const { domain, httpsPort } = siteEntity;
      this.service.check(res.id, domain, httpsPort);
    }
    this.auditLog({ content: `新增了站点IP「${bean.ipAddress}」(ID:${res.id})` });
    return this.ok(res);
  }

  @Post("/update", { description: Constants.per.authOnly, summary: "更新站点IP" })
  async update(@Body(ALL) bean) {
    await this.checkOwner(this.service, bean.id, "write");
    if (bean.siteId != null) {
      await this.checkOwner(this.siteInfoService, bean.siteId, "write");
    }
    delete bean.userId;
    delete bean.projectId;
    await this.service.update(bean);
    const siteEntity = await this.siteInfoService.info(bean.siteId);
    if (!siteEntity.disabled) {
      const { domain, httpsPort } = siteEntity;
      this.service.check(siteEntity.id, domain, httpsPort);
    }
    this.auditLog({ content: `修改了站点IP(ID:${bean.id})` });
    return this.ok();
  }
  @Post("/info", { description: Constants.per.authOnly, summary: "查询站点IP详情" })
  async info(@Query("id") id: number) {
    await this.checkOwner(this.service, id, "read");
    return await super.info(id);
  }

  @Post("/delete", { description: Constants.per.authOnly, summary: "删除站点IP" })
  async delete(@Query("id") id: number) {
    await this.checkOwner(this.service, id, "write");
    const entity = await this.service.info(id);
    const res = await super.delete(id);
    await this.service.updateIpCount(entity.siteId);
    this.auditLog({ content: `删除了站点IP「${entity.ipAddress}」(ID:${id})` });
    return res;
  }

  @Post("/check", { description: Constants.per.authOnly, summary: "检查站点IP" })
  async check(@Body("id") id: number) {
    await this.checkOwner(this.service, id, "read");
    const entity = await this.service.info(id);
    const siteEntity = await this.siteInfoService.info(entity.siteId);
    const domain = siteEntity.domain;
    const port = siteEntity.httpsPort;
    this.service.check(id, domain, port);
    return this.ok();
  }

  @Post("/checkAll", { description: Constants.per.authOnly, summary: "检查所有站点IP" })
  async checkAll(@Body("siteId") siteId: number) {
    await this.checkOwner(this.siteInfoService, siteId, "read");
    const siteEntity = await this.siteInfoService.info(siteId);
    await this.service.syncAndCheck(siteEntity);
    return this.ok();
  }

  @Post("/sync", { description: Constants.per.authOnly, summary: "同步站点IP" })
  async sync(@Body("siteId") siteId: number) {
    await this.checkOwner(this.siteInfoService, siteId, "write");
    const entity = await this.siteInfoService.info(siteId);
    await this.service.sync(entity);
    return this.ok();
  }

  @Post("/import", { description: Constants.per.authOnly, summary: "导入站点IP" })
  async doImport(@Body(ALL) body: any) {
    const { userId, projectId } = await this.getProjectUserIdWrite();
    await this.checkOwner(this.siteInfoService, body.siteId, "write");
    await this.service.doImport({
      text: body.text,
      userId,
      siteId: body.siteId,
      projectId,
    });
    this.auditLog({ content: `导入了站点IP 「${body.text}」` });
    return this.ok();
  }
}
