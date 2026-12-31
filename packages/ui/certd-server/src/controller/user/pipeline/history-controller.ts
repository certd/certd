import { CommonException, Constants, CrudController, PermissionException, SysSettingsService } from "@certd/lib-server";
import { ALL, Body, Controller, Inject, Post, Provide, Query } from "@midwayjs/core";
import { ApiTags } from "@midwayjs/swagger";
import { In } from "typeorm";
import { HistoryLogService } from "../../../modules/pipeline/service/history-log-service.js";
import { HistoryService } from "../../../modules/pipeline/service/history-service.js";
import { PipelineService } from "../../../modules/pipeline/service/pipeline-service.js";
import { AuthService } from "../../../modules/sys/authority/service/auth-service.js";

/**
 * 证书
 */
@Provide()
@Controller("/api/pi/history")
@ApiTags(["pipeline-history"])
export class HistoryController extends CrudController<HistoryService> {
  @Inject()
  service: HistoryService;
  @Inject()
  pipelineService: PipelineService;
  @Inject()
  logService: HistoryLogService;

  @Inject()
  authService: AuthService;

  @Inject()
  sysSettingsService: SysSettingsService;


  getService(): HistoryService {
    return this.service;
  }

  @Post("/page", { description: Constants.per.authOnly, summary: "查询流水线执行历史分页列表" })
  async page(@Body(ALL) body: any) {
    const { projectId, userId } = await this.getProjectUserIdRead();
    body.query.projectId = projectId;

    const isAdmin = await this.authService.isAdmin(this.ctx);
    const publicSettings = await this.sysSettingsService.getPublicSettings();
    const pipelineQuery: any = {};
    if (!(publicSettings.managerOtherUserPipeline && isAdmin)) {
      body.query.userId = userId;
      pipelineQuery.userId = userId;
    }
    if (projectId) {
      pipelineQuery.projectId = projectId;
    }

    let pipelineIds: any = null;
    const pipelineTitle = body.query?.pipelineTitle;
    delete body.query.pipelineTitle;
    if (pipelineTitle) {
      const pipelines = await this.pipelineService.list({
        query: pipelineQuery,
        buildQuery: qb => {
          qb.andWhere("title like :title", { title: `%${pipelineTitle}%` });
        },
      });
      pipelineIds = pipelines.map(p => p.id);
    }

    const buildQuery = qb => {
      if (pipelineIds) {
        qb.andWhere({
          pipelineId: In(pipelineIds),
        });
      }
    };

    const res = await this.service.page({
      query: body.query,
      page: body.page,
      sort: body.sort,
      buildQuery,
    });

    return this.ok(res);
  }

  @Post("/list", { description: Constants.per.authOnly, summary: "查询流水线执行历史列表" })
  async list(@Body(ALL) body) {
    const { projectId, userId } = await this.getProjectUserIdRead();
    if (!body) {
      body = {};
    }
    if (projectId) {
      body.projectId = projectId;
    }

    const isAdmin = this.authService.isAdmin(this.ctx);
    if (!isAdmin) {
      body.userId = userId;
    }

    if (body.pipelineId == null) {
      return this.ok([]);
    }
    const buildQuery = qb => {
      qb.limit(20);
    };
    const withDetail = body.withDetail;
    delete body.withDetail;
    let select: any = null;
    if (!withDetail) {
      select = {
        pipeline: true, // 后面这里改成false
        id: true,
        userId: true,
        pipelineId: true,
        status: true,
        // startTime: true,
        triggerType: true,
        endTime: true,
        createTime: true,
        updateTime: true,
        projectId: true,
      };
    }
    const listRet = await this.getService().list({
      query: body,
      sort: { prop: "id", asc: false },
      buildQuery,
      select,
    });

    for (const item of listRet) {
      if (!item.pipeline) {
        continue;
      }
      const json = JSON.parse(item.pipeline);
      delete json.stages;
      item.pipeline = json;

      //@ts-ignore
      item.version = json.version;
      item.status = json.status.result;
      delete item.pipeline;
    }

    return this.ok(listRet);
  }

  @Post("/delete", { description: Constants.per.authOnly, summary: "删除流水线执行历史" })
  async delete(@Query("id") id: number) {
    await this.checkOwner(this.getService(), id, "write", true);
    await super.delete(id);
    return this.ok();
  }

  @Post("/deleteByIds", { description: Constants.per.authOnly, summary: "批量删除流水线执行历史" })
  async deleteByIds(@Body(ALL) body: any) {
    let { userId ,projectId} = await this.getProjectUserIdWrite();
    const isAdmin = this.authService.isAdmin(this.ctx);
    if (isAdmin) {
      userId = null;
      projectId = null;
    }
    await this.getService().deleteByIds(body.ids, userId, projectId);
    return this.ok();
  }

  @Post("/detail", { description: Constants.per.authOnly, summary: "查询流水线执行历史详情" })
  async detail(@Query("id") id: number) {
    await this.checkOwner(this.getService(), id, "read", true);
    const detail = await this.service.detail(id);
    return this.ok(detail);
  }

  @Post("/logs", { description: Constants.per.authOnly, summary: "查询流水线执行日志" })
  async logs(@Query("id") id: number) {
    await this.checkOwner(this.logService, id, "read", true);
    const logInfo = await this.logService.info(id);
    return this.ok(logInfo);
  }

}
