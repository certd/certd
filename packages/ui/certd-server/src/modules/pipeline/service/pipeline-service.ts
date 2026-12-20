import { Config, Inject, Provide, Scope, ScopeEnum, sleep } from "@midwayjs/core";
import { InjectEntityModel } from "@midwayjs/typeorm";
import { And, In, MoreThan, Not, Repository } from "typeorm";
import {
  AccessEntity,
  AccessService,
  BaseService,
  isEnterprise,
  NeedSuiteException,
  NeedVIPException,
  PageReq,
  PermissionException,
  SysPublicSettings,
  SysSettingsService,
  SysSiteInfo,
  ValidateException,
} from "@certd/lib-server";
import { PipelineEntity } from "../entity/pipeline.js";
import { PipelineDetail } from "../entity/vo/pipeline-detail.js";
import {
  AfterTask,
  Executor,
  IAccessService,
  ICnameProxyService,
  INotificationService,
  Notification,
  Pipeline,
  pluginRegistry,
  ResultType,
  RunHistory,
  RunnableCollection,
  Step,
  SysInfo,
  UserInfo,
} from "@certd/pipeline";
import { DbStorage } from "./db-storage.js";
import { StorageService } from "./storage-service.js";
import { Cron } from "../../cron/cron.js";
import { HistoryService } from "./history-service.js";
import { HistoryEntity } from "../entity/history.js";
import { HistoryLogEntity } from "../entity/history-log.js";
import { HistoryLogService } from "./history-log-service.js";
import { EmailService } from "../../basic/service/email-service.js";
import { UserService } from "../../sys/authority/service/user-service.js";
import { CnameRecordService } from "../../cname/service/cname-record-service.js";
import { PluginConfigGetter } from "../../plugin/service/plugin-config-getter.js";
import dayjs from "dayjs";
import { DbAdapter } from "../../db/index.js";
import { checkPlus, isComm, isPlus } from "@certd/plus-core";
import { logger, utils } from "@certd/basic";
import { UrlService } from "./url-service.js";
import { NotificationService } from "./notification-service.js";
import { SecurityBanService, UserSuiteEntity, UserSuiteService } from "@certd/commercial-core";
import { ApplyTaskInfo, CertInfoService } from "../../monitor/service/cert-info-service.js";
import { SiteInfoService } from "../../monitor/service/site-info-service.js";
import { TaskServiceBuilder } from "./getter/task-service-getter.js";
import { nanoid } from "nanoid";
import { applyRandomTimeToTriggers } from "./cron-random-time.js";
import { cloneDeep, set } from "lodash-es";
import { executorQueue } from "@certd/lib-server";
import parser from "cron-parser";
import { ProjectService } from "../../sys/enterprise/service/project-service.js";
import { CertApplyStepInputPatch, updateCertApplyStepInputs } from "./pipeline-batch-update.js";
import { calcNextSuiteCountUsed } from "./pipeline-suite-limit.js";
import { CertApplyTemplateParams } from "../../cert/service/cert-apply-template-fields.js";
import { UserSettingsService } from "../../mine/service/user-settings-service.js";
import { SiteInfoEntity } from "../../monitor/entity/site-info.js";
import { SiteIpEntity } from "../../monitor/entity/site-ip.js";
import { JobHistoryEntity } from "../../monitor/entity/job-history.js";
import { CertInfoEntity } from "../../monitor/entity/cert-info.js";
const runningTasks: Map<string | number, Executor> = new Map();

/**
 * 证书申请
 */
@Provide()
@Scope(ScopeEnum.Request, { allowDowngrade: true })
export class PipelineService extends BaseService<PipelineEntity> {
  @InjectEntityModel(PipelineEntity)
  repository: Repository<PipelineEntity>;
  @Inject()
  emailService: EmailService;
  @Inject()
  accessService: AccessService;
  @Inject()
  cnameRecordService: CnameRecordService;
  @Inject()
  storageService: StorageService;
  @Inject()
  historyService: HistoryService;
  @Inject()
  historyLogService: HistoryLogService;
  @Inject()
  pluginConfigGetter: PluginConfigGetter;

  @Inject()
  taskServiceBuilder: TaskServiceBuilder;

  @Inject()
  sysSettingsService: SysSettingsService;

  @Inject()
  userService: UserService;

  @Inject()
  userSuiteService: UserSuiteService;

  @Inject()
  securityBanService: SecurityBanService;

  @Inject()
  cron: Cron;

  @Config("certd")
  private certdConfig: any;

  @Inject()
  urlService: UrlService;

  @Inject()
  notificationService: NotificationService;

  @Inject()
  dbAdapter: DbAdapter;

  @Inject()
  certInfoService: CertInfoService;

  @Inject()
  siteInfoService: SiteInfoService;

  @Inject()
  projectService: ProjectService;
  @Inject()
  userSettingsService: UserSettingsService;

  //@ts-ignore
  getRepository() {
    return this.repository;
  }

  async add(bean: PipelineEntity) {
    bean.status = ResultType.none;
    if (bean.order == null) {
      bean.order = 0;
    }
    await this.save(bean);
    return bean;
  }

  async page(pageReq: PageReq<PipelineEntity>) {
    //模版流水线不要被查询出来
    set(pageReq, "query.isTemplate", false);
    const query = pageReq.query as any;
    if (query?.remainDays != null) {
      const remainDays = Number(query.remainDays);
      if (![15, 30, 60].includes(remainDays)) {
        throw new ValidateException("剩余日期筛选参数错误");
      }
      delete query.remainDays;
      let pipelineIds = await this.findPipelineIdsByRemainDays(query, remainDays);
      if (query.id != null) {
        pipelineIds = pipelineIds.filter(id => String(id) === String(query.id));
      }
      query.id = In(pipelineIds);
    }
    const result = await super.page(pageReq);
    await this.fillLastVars(result.records);

    for (const item of result.records) {
      if (!item.content) {
        continue;
      }
      const pipeline = JSON.parse(item.content);
      let stepCount = 0;
      if (pipeline.stages) {
        RunnableCollection.each(pipeline.stages, (runnable: any) => {
          if (runnable.runnableType === "step") {
            stepCount++;
          }
        });
      }
      // @ts-ignore
      item.stepCount = stepCount;
      if (item.triggerCount == 0) {
        item.triggerCount = pipeline.triggers?.length;
      }

      //获取下次执行时间
      if (pipeline.triggers?.length > 0) {
        const triggers = pipeline.triggers.filter(item => item.type === "timer");
        if (triggers && triggers.length > 0) {
          const nextTimes: any = [];
          for (const item of triggers) {
            if (!item.props?.cron) {
              continue;
            }
            const ret = this.getCronNextTimes(item.props?.cron, 1);
            nextTimes.push(...ret);
          }
          item.nextRunTime = nextTimes[0];
        }
      }

      delete item.content;
    }

    return result;
  }

  private async findPipelineIdsByRemainDays(query: any, remainDays: number): Promise<number[]> {
    const pipelines = await this.repository.find({
      select: {
        id: true,
      },
      where: query,
    });
    if (pipelines.length === 0) {
      return [];
    }
    const pipelineIdSet = new Set(pipelines.map(item => Number(item.id)));
    const vars = await this.storageService.findPipelineVars(pipelines.map(item => item.id));
    const matchedIds = new Set<number>();
    const oneDay = 24 * 60 * 60 * 1000;
    const now = Date.now();
    for (const varEntity of vars) {
      const pipelineId = Number(varEntity.namespace);
      if (!pipelineIdSet.has(pipelineId)) {
        continue;
      }
      try {
        const value = JSON.parse(varEntity.value);
        const certExpiresTime = Number(value?.value?.certExpiresTime);
        if (!Number.isFinite(certExpiresTime)) {
          continue;
        }
        const remainingDays = (certExpiresTime - now) / oneDay;
        if (remainingDays <= remainDays) {
          matchedIds.add(pipelineId);
        }
      } catch {
        // 历史变量可能不是合法JSON，忽略无效记录
      }
    }
    return Array.from(matchedIds);
  }

  getCronNextTimes(cron: string, count = 1) {
    if (cron == null) {
      return [];
    }
    const nextTimes = [];
    try {
      const interval = parser.parseExpression(cron);
      for (let i = 0; i < count; i++) {
        const next = interval.next().getTime();
        nextTimes.push(dayjs(next).format("YYYY-MM-DD HH:mm:ss"));
      }
    } catch (e) {
      //历史数据中可能存在无效的cron表达式（例如2月31号），这里容错，避免流水线列表接口报错
      logger.warn(`cron表达式解析失败：${cron}`, e);
    }
    return nextTimes;
  }

  private async fillLastVars(records: PipelineEntity[]) {
    const pipelineIds: number[] = [];
    const recordMap = {};
    for (const record of records) {
      pipelineIds.push(record.id);
      recordMap[record.id] = record;
      record.title = record.title + "";
    }
    if (pipelineIds?.length > 0) {
      const vars = await this.storageService.findPipelineVars(pipelineIds);
      for (const varEntity of vars) {
        const record = recordMap[varEntity.namespace];
        if (record) {
          const value = JSON.parse(varEntity.value);
          record.lastVars = value.value;
        }
      }
    }
  }

  public async registerTriggerById(pipelineId) {
    if (pipelineId == null) {
      return;
    }
    const info = await this.info(pipelineId);
    if (!info) {
      return;
    }
    if (!info.disabled) {
      const pipeline = JSON.parse(info.content);
      this.registerTriggers(pipeline, false);
    } else {
      this.unregisterTriggers(info);
    }
  }

  public async registerTrigger(info: PipelineEntity) {
    if (info == null) {
      return;
    }
    if (info && !info.disabled) {
      const pipeline = JSON.parse(info.content);
      this.registerTriggers(pipeline, false);
    }
  }

  /**
   * 获取详情
   * @param id
   */
  async detail(id) {
    const pipeline = await this.info(id);
    await this.fillLastVars([pipeline]);
    return new PipelineDetail(pipeline);
  }

  async update(bean: Partial<PipelineEntity>) {
    //更新非trigger部分
    await super.update(bean);
  }

  async save(bean: PipelineEntity) {
    let old = null;
    if (bean.id > 0) {
      //修改
      old = await this.info(bean.id);
      if (bean.order == null) {
        bean.order = old.order;
      }
      bean.userId = old.userId;
      bean.projectId = old.projectId;
      if (bean.content == null) {
        bean.content = old.content;
      }
    }
    if (bean.order == null) {
      bean.order = 0;
    }
    if (!old || !old.webhookKey) {
      bean.webhookKey = await this.genWebhookKey();
    }

    const isUpdate = bean.id > 0 && old != null;

    const pipeline = JSON.parse(bean.content || "{}");
    RunnableCollection.initPipelineRunnableType(pipeline);
    pipeline.userId = bean.userId;
    pipeline.projectId = bean.projectId;
    if (bean.id) {
      pipeline.id = bean.id;
    }
    // 收集流水线中所有证书申请任务（CertApply 类步骤）：仓库按任务 id 维护 active 记录，保持一一对应
    const applyTasks: ApplyTaskInfo[] = [];
    if (pipeline.stages) {
      RunnableCollection.each(pipeline.stages, (runnable: any) => {
        if (runnable.runnableType === "step" && runnable.type.indexOf("CertApply") >= 0) {
          applyTasks.push({
            taskId: runnable.id,
            domains: runnable.input.domains || [],
          });
        }
      });
    }
    // 流水线占用的全部域名（用于配额校验，多申请任务时汇总）
    const allDomains: string[] = [];
    for (const task of applyTasks) {
      allDomains.push(...task.domains);
    }

    await this.checkMaxPipelineCount(bean, pipeline, allDomains, old);

    if (!bean.status) {
      bean.status = ResultType.none;
    }

    if (!isUpdate) {
      //如果是添加，先保存一下，获取到id，更新pipeline.id
      await this.addOrUpdate(bean);
    }

    await this.doUpdatePipelineJson(bean, pipeline);

    // 保存域名信息到证书仓库：维护该流水线的“空证书记录”（占位记录，certInfo 为空）
    // 【重要，不要删除】开放接口（OpenAPI autoApply）在触发申请证书前，会先查询证书仓库中是否有该流水线的记录：
    // 有记录（即使证书内容为空）说明该流水线已存在、证书正在申请中，直接复用/触发已有流水线；
    // 若没有这条空记录，证书申请成功前的空窗期内，开放接口每次调用都会重复创建新流水线。
    let fromType = "pipeline";
    if (bean.type === "cert_upload") {
      fromType = "upload";
    } else if (bean.type === "cert_auto") {
      fromType = "auto";
    }
    const userId = bean.userId;
    const projectId = bean.projectId ?? null;
    // 同步证书仓库：每个申请任务一条 active 记录（没有则创建空占位），并删除流水线中已不存在任务的孤儿 active 记录
    await this.certInfoService.updateDomains(pipeline.id, userId, projectId, applyTasks, fromType);

    return {
      ...bean,
      version: pipeline.version,
    };
  }

  /**
   * 更新Pipeline， 包括trigger
   * @param bean
   * @param pipeline
   */
  async doUpdatePipelineJson(bean: PipelineEntity, pipeline: Pipeline) {
    //保存前校验定时触发器cron表达式，避免无效表达式（例如2月31号）入库后导致流水线列表加载和定时任务注册报错
    this.checkTriggers(pipeline);
    await this.unregisterTriggers(bean);
    if (pipeline.title) {
      bean.title = pipeline.title;
    }
    pipeline.id = bean.id;

    if (pipeline.version == null) {
      pipeline.version = 0;
    }
    pipeline.version++;

    bean.triggerCount = pipeline.triggers?.filter(trigger => trigger.type === "timer").length || 0;

    bean.content = JSON.stringify(pipeline);
    await this.addOrUpdate(bean);
    await this.registerTrigger(bean);
    return bean;
  }
  /**
   * 校验流水线中所有定时触发器（timer）的cron表达式是否有效
   * cron-parser无法解析的表达式（例如2月31号）会导致流水线列表加载和定时任务注册报错，保存前必须拦截
   */
  private checkTriggers(pipeline: Pipeline) {
    if (pipeline.triggers == null) {
      return;
    }
    for (const trigger of pipeline.triggers) {
      if (trigger.type !== "timer") {
        continue;
      }
      const cron = trigger.props?.cron;
      if (cron == null || cron.trim() === "") {
        continue;
      }
      this.checkCronExpression(cron);
    }
  }

  /**
   * 校验单个cron表达式是否可被cron-parser解析，不可解析时抛出友好错误
   */
  private checkCronExpression(cron: string) {
    try {
      parser.parseExpression(cron.trim());
    } catch (e) {
      throw new ValidateException(`定时触发cron表达式无效：${cron.trim()}，请检查日期是否正确（例如2月没有31号）`);
    }
  }

  private async checkMaxPipelineCount(bean: PipelineEntity, pipeline: Pipeline, domains: string[], old?: PipelineEntity) {
    // if (!isPlus()) {
    //   const count = await this.repository.count();
    //   if (count >= freeCount) {
    //     throw new NeedVIPException(`基础版最多只能创建${freeCount}条流水线`);
    //   }
    // }
    if (isEnterprise()) {
      //企业模式不限制
      checkPlus();
      return;
    }
    // if(old.isTemplate){
    //   //模版不限制
    //   return;
    // }
    if (isComm()) {
      //校验pipelineCount
      const suiteSetting = await this.userSuiteService.getSuiteSetting();
      if (suiteSetting.enabled) {
        const userSuite = await this.userSuiteService.getMySuiteDetail(bean.userId);
        if (!old && userSuite?.pipelineCount.max != -1 && userSuite?.pipelineCount.used + 1 > userSuite?.pipelineCount.max) {
          throw new NeedSuiteException(`对不起，您最多只能创建${userSuite?.pipelineCount.max}条流水线，请购买或升级套餐`);
        }
        let oldDomainCount = 0;
        let oldWildcardDomainCount = 0;
        if (old?.id) {
          const oldCertInfo = await this.certInfoService.getByPipelineId(old.id);
          oldDomainCount = oldCertInfo?.domainCount ?? 0;
          oldWildcardDomainCount = oldCertInfo?.wildcardDomainCount ?? 0;
        }

        const nextDomainCountUsed = calcNextSuiteCountUsed(userSuite.domainCount.used, oldDomainCount, domains.length);
        if (userSuite.domainCount.max != -1 && nextDomainCountUsed > userSuite.domainCount.max) {
          throw new NeedSuiteException(`对不起，您最多只能添加${userSuite.domainCount.max}个域名，请购买或升级套餐`);
        }

        const suiteWildcardDomainCount = userSuite.wildcardDomainCount;
        const wildcardDomainCount = this.certInfoService.countWildcardDomains(domains);
        const nextWildcardDomainCountUsed = calcNextSuiteCountUsed(suiteWildcardDomainCount.used, oldWildcardDomainCount, wildcardDomainCount);
        if (suiteWildcardDomainCount.max != -1 && nextWildcardDomainCountUsed > suiteWildcardDomainCount.max) {
          throw new NeedSuiteException(`对不起，您最多只能添加${suiteWildcardDomainCount.max}个泛域名，请购买或升级套餐`);
        }
      }
    } else if (!old) {
      //非商业版校验用户最大流水线数量
      const userId = bean.userId;
      const userIsAdmin = await this.userService.isAdmin(userId);
      if (!userIsAdmin) {
        //非管理员用户，限制pipeline数量
        const count = await this.repository.count({ where: { userId } });
        const sysPublic = await this.sysSettingsService.getSetting<SysPublicSettings>(SysPublicSettings);
        const limitUserPipelineCount = sysPublic.limitUserPipelineCount;
        if (limitUserPipelineCount && limitUserPipelineCount > 0 && count >= limitUserPipelineCount) {
          throw new NeedVIPException(`普通用户最多只能创建${limitUserPipelineCount}条流水线`);
        }
      }
    }
  }

  async foreachPipeline(callback: (pipeline: PipelineEntity) => void) {
    const idEntityList = await this.repository.find({
      select: {
        id: true,
      },
      where: {
        disabled: false,
        isTemplate: false,
      },
    });
    const ids = idEntityList.map(item => {
      return item.id;
    });

    //id 分段
    const idsSpan = [];
    let arr = [];
    for (let i = 0; i < ids.length; i++) {
      if (i % 20 === 0) {
        arr = [];
        idsSpan.push(arr);
      }
      arr.push(ids[i]);
    }

    //分段加载记录
    for (const idArr of idsSpan) {
      const list = await this.repository.findBy({
        id: In(idArr),
      });

      for (const entity of list) {
        await callback(entity);
      }
    }
  }

  async stopOtherUserPipeline(userId: number) {
    await this.foreachPipeline(async entity => {
      if (entity.userId !== userId) {
        await this.unregisterTriggers(entity.id);
      }
    });
  }

  /**
   * 应用启动后初始加载记录
   */
  async onStartup(immediateTriggerOnce: boolean, onlyAdminUser: boolean) {
    // 服务重启后，之前处于运行中的历史不会再结束，先兜底标记失败
    await this.historyService.markRunningAsInterrupted();
    await this.foreachPipeline(async entity => {
      if (onlyAdminUser && entity.userId !== 1) {
        return;
      }
      const pipeline = JSON.parse(entity.content ?? "{}");
      try {
        await this.registerTriggers(pipeline, immediateTriggerOnce);
      } catch (e) {
        logger.error("加载定时trigger失败：", e);
      }
    });
    logger.info("定时器数量：", this.cron.getTaskSize());
  }

  async registerTriggers(pipeline?: Pipeline, immediateTriggerOnce = false) {
    if (pipeline?.triggers == null) {
      return;
    }
    for (const trigger of pipeline.triggers) {
      this.registerCron(pipeline.id, pipeline.userId, trigger);
    }

    if (immediateTriggerOnce) {
      try {
        await this.trigger(pipeline.id);
        await sleep(200);
      } catch (e) {
        logger.error(e);
      }
    }
  }

  /** 触发执行，前置检查通过后返回执行信息，不等待流水线完成。 */
  async trigger(id: number, stepId?: string) {
    return await this.run({ id, stepId, wait: false });
  }

  async checkHasDeployCount(pipelineId: number, userId: number) {
    try {
      return await this.userSuiteService.checkHasDeployCount(userId);
    } catch (e) {
      if (e instanceof NeedSuiteException) {
        logger.error(e.message);
        await this.update({
          id: pipelineId,
          status: "no_deploy_count",
        });
      }
      throw e;
    }
  }

  //@ts-ignore
  async delete(id: any) {
    await this.unregisterTriggers(id);
    //TODO 删除storage
    // const storage = new DbStorage(pipeline.userId, this.storageService);
    // await storage.remove(pipeline.id);
    await super.delete([id]);
    await this.historyService.deleteByPipelineId(id);
    await this.historyLogService.deleteByPipelineId(id);
    await this.certInfoService.deleteByPipelineId(id);
  }

  async deleteUserData(req: { keepUserIds: number[]; currentUserId: number }) {
    if (!Array.isArray(req.keepUserIds) || req.keepUserIds.some(id => !Number.isInteger(id) || id <= 0)) {
      throw new ValidateException("保留用户ID必须为正整数");
    }
    if (!Number.isInteger(req.currentUserId) || req.currentUserId <= 0) {
      throw new ValidateException("当前用户ID无效");
    }

    const protectedUserIds = Array.from(new Set([...req.keepUserIds, req.currentUserId, -1, 0]));
    const targetUserId = And(MoreThan(0), Not(In(protectedUserIds)));
    const activeHistories = await this.historyService.find({
      where: {
        userId: targetUserId,
        status: In([ResultType.start, "running"]),
      },
      select: { id: true },
    });
    for (const history of activeHistories) {
      await this.cancel(history.id);
    }

    const cleanup = (await this.transaction(async manager => {
      const pipelineRepository = manager.getRepository(PipelineEntity);
      const siteRepository = manager.getRepository(SiteInfoEntity);
      const pipelines = await pipelineRepository.find({
        where: { userId: targetUserId },
        select: { id: true },
      });
      const pipelineIds = pipelines.map(pipeline => pipeline.id);
      let retainedHistories: HistoryEntity[] = [];
      if (pipelineIds.length > 0) {
        retainedHistories = await manager.getRepository(HistoryEntity).find({
          where: {
            pipelineId: In(pipelineIds),
            userId: In(protectedUserIds),
          },
          select: { pipelineId: true },
        });
      }
      const sites = await siteRepository.find({
        where: { userId: targetUserId },
        select: { userId: true, projectId: true },
      });

      await manager.getRepository(HistoryLogEntity).delete({ userId: targetUserId });
      await manager.getRepository(HistoryEntity).delete({ userId: targetUserId });
      await manager.getRepository(JobHistoryEntity).delete({ userId: targetUserId });
      await manager.getRepository(SiteIpEntity).delete({ userId: targetUserId });
      await manager.getRepository(SiteInfoEntity).delete({ userId: targetUserId });
      await manager.getRepository(CertInfoEntity).delete({ userId: targetUserId });
      await manager.getRepository(AccessEntity).delete({ userId: targetUserId });
      await pipelineRepository.delete({ userId: targetUserId });

      return { pipelineIds, sites, retainedHistoryPipelineIds: retainedHistories.map(history => history.pipelineId) };
    })) as { pipelineIds: number[]; sites: SiteInfoEntity[]; retainedHistoryPipelineIds: number[] };

    const retainedHistoryPipelineIds = new Set(cleanup.retainedHistoryPipelineIds);
    for (const pipelineId of cleanup.pipelineIds) {
      const cronPrefix = `pipeline.${pipelineId}.trigger.`;
      const taskNames = this.cron.queue.filter(task => task.name.startsWith(cronPrefix)).map(task => task.name);
      for (const taskName of taskNames) {
        this.cron.remove(taskName);
      }
      if (!retainedHistoryPipelineIds.has(pipelineId)) {
        this.historyService.deleteFilesByPipelineId(pipelineId);
      }
    }

    const siteScopes = new Set<string>();
    for (const site of cleanup.sites) {
      const key = `${site.userId}_${site.projectId || ""}`;
      if (siteScopes.has(key)) {
        continue;
      }
      siteScopes.add(key);
      this.siteInfoService.clearSiteMonitorJob(site.userId, site.projectId);
    }
  }

  async unregisterTriggers(id: number | PipelineEntity) {
    if (id == null) {
      return;
    }
    let pipeline: PipelineEntity = null;
    if (typeof id === "number") {
      pipeline = await this.info(id);
    } else {
      pipeline = id;
      id = pipeline.id;
    }
    if (!pipeline) {
      return;
    }
    const pipelineObj = JSON.parse(pipeline.content);
    if (pipelineObj.triggers) {
      for (const trigger of pipelineObj.triggers) {
        this.removeCron(id, trigger);
      }
    }
  }

  removeCron(pipelineId, trigger) {
    const name = this.buildCronKey(pipelineId, trigger.id);
    this.cron.remove(name);
    logger.info("当前定时器数量：", this.cron.getTaskSize());
  }

  registerCron(pipelineId: number, userId: number, trigger) {
    if (pipelineId == null) {
      logger.warn("pipelineId为空，无法注册定时任务");
      return;
    }

    let cron = trigger.props?.cron;
    if (cron == null) {
      return;
    }
    cron = cron.trim();
    if (cron.startsWith("* * ")) {
      // "* * " 为4个字符，需要跳过整个前缀，否则会吃掉第3个字段（日）的首字符
      cron = "0 0 " + cron.substring(4);
    }
    if (cron.startsWith("* ")) {
      cron = "0 " + cron.substring(2);
    }
    //校验cron表达式有效性，无效（例如2月31号）时跳过注册，避免保存或启动时抛异常
    try {
      parser.parseExpression(cron);
    } catch (e) {
      logger.warn(`cron表达式无效，跳过定时任务注册：${cron}`, e);
      return;
    }
    const triggerId = trigger.id;
    const name = this.buildCronKey(pipelineId, triggerId);
    this.cron.remove(name);
    this.cron.register({
      name,
      cron,
      job: async () => {
        logger.info("定时任务触发：", pipelineId, triggerId);
        if (pipelineId == null) {
          logger.warn("pipelineId为空,无法执行");
          return;
        }
        //加入执行队列
        executorQueue.addTask(userId, {
          task: async () => {
            try {
              await this.run({ id: pipelineId, triggerId });
            } catch (e) {
              logger.error("定时job执行失败：", e);
            }
          },
        });
      },
    });
    logger.info("当前定时器数量：", this.cron.getTaskSize());
  }

  async isPipelineValidTimeEnabled(entity: PipelineEntity) {
    const settings = await this.sysSettingsService.getPublicSettings();
    if (isPlus() && settings.pipelineValidTimeEnabled) {
      if (entity.validTime > 0 && entity.validTime < Date.now()) {
        return false;
      }
    }
    return true;
  }

  async beforeCheck(entity: PipelineEntity) {
    const pipelineIds = [entity.id];
    const securityBanRequest = { userId: entity.userId, pipelineIds, scope: "pipeline" as const };
    const isSecurityBanned = await this.securityBanService.isBlocked(securityBanRequest);
    if (isSecurityBanned) {
      throw new Error(`流水线${entity.id}已被安全策略禁止运行`);
    }

    if (isEnterprise()) {
      checkPlus();
      return {};
    }

    const validTimeEnabled = await this.isPipelineValidTimeEnabled(entity);
    if (!validTimeEnabled) {
      throw new Error(`流水线${entity.id}已过期，不予执行`);
    }

    let suite: UserSuiteEntity = null;
    if (isComm()) {
      suite = await this.checkHasDeployCount(entity.id, entity.userId);
    }
    await this.checkUserStatus(entity.userId);

    return {
      suite,
    };
  }

  /**
   * 执行流水线。triggerId 为空时按手动执行，stepId 为 ALL 时清空所有状态。
   * wait=false 仍等待前置检查与初始化，返回执行信息后由后台继续运行。
   */
  async run(req: { id: number; triggerId?: string; stepId?: string; wait?: boolean }) {
    const { triggerId = null, stepId, wait = true } = req;
    const entity: PipelineEntity = await this.info(req.id);
    if (!entity) {
      throw new ValidateException(`流水线${req.id}不存在`);
    }
    const { suite } = await this.beforeCheck(entity);

    const id = entity.id;
    const pipeline = JSON.parse(entity.content);
    if (!pipeline.id) {
      pipeline.id = id;
    }

    if (entity.userId != null) {
      pipeline.userId = entity.userId;
      pipeline.projectId = entity.projectId;
    }

    if (!pipeline.stages || pipeline.stages.length === 0) {
      return;
    }

    const triggerType = this.getTriggerType(triggerId, pipeline);
    if (triggerType == null) {
      return;
    }

    if (triggerType !== "user") {
      if (entity.disabled) {
        logger.info(`流水线${entity.id}已禁用，不予执行`);
        return;
      }
    }

    const doSaveHistory = async (history: RunHistory) => {
      //保存执行历史
      try {
        logger.info("保存执行历史：", history.id);
        await this.saveHistory(history);
      } catch (e) {
        const pipelineEntity = new PipelineEntity();
        pipelineEntity.id = id;
        pipelineEntity.status = "error";
        pipelineEntity.lastHistoryTime = history.pipeline.status.startTime;
        await this.update(pipelineEntity);
        logger.error("保存执行历史失败：", e);
        throw e;
      }
    };
    class HistorySaver {
      latest: RunHistory = null;
      interval: any = null;
      started = false;
      async save() {
        const latest = this.latest;
        this.latest = null;
        if (latest == null) {
          return;
        }
        await doSaveHistory(latest);
      }
      async start() {
        this.started = true;
        //先存一次，确保有数据
        await this.save();
        setTimeout(() => {
          //2秒后保存一次，尽快显示第一个任务的状态
          this.save();
        }, 1000 * 2);
        this.interval = setInterval(() => {
          //之后每5秒保存一次
          this.save();
        }, 1000 * 5);
      }
      async push(history: RunHistory) {
        this.latest = history;
        if (!this.started) {
          await this.start();
        }
      }
      async done() {
        clearInterval(this.interval);
        await this.save();
      }
    }

    const historySaver = new HistorySaver();
    const onChanged = async (history: RunHistory) => {
      await historySaver.push(history);
    };
    const onFinished = async (history: RunHistory) => {
      await onChanged(history);
      await historySaver.done();
    };

    const userId = entity.userId;
    const projectId = entity.projectId;
    let userIsAdmin = false;

    if (projectId && projectId > 0) {
      userIsAdmin = await this.projectService.isAdmin(projectId);
    } else if (userId > 0) {
      userIsAdmin = await this.userService.isAdmin(userId);
    }
    const user: UserInfo = {
      id: userId,
      role: userIsAdmin ? "admin" : "user",
    };

    const historyId = await this.historyService.start(entity, triggerType);
    await this.userSettingsService.incrementStatistic(entity.userId, entity.projectId, "genCertCount.totalPipelineRuns");
    const sysInfo: SysInfo = {};
    if (isComm()) {
      const siteInfo = await this.sysSettingsService.getSetting<SysSiteInfo>(SysSiteInfo);
      sysInfo.title = siteInfo.title;
    }

    const taskServiceGetter = this.taskServiceBuilder.create({
      userId,
      projectId,
    });
    const accessGetter = await taskServiceGetter.get<IAccessService>("accessService");
    const notificationGetter = await taskServiceGetter.get<INotificationService>("notificationService");
    const cnameProxyService = await taskServiceGetter.get<ICnameProxyService>("cnameProxyService");
    const executor = new Executor({
      user,
      pipeline,
      onChanged,
      onFinished,
      accessService: accessGetter,
      cnameProxyService,
      pluginConfigService: this.pluginConfigGetter,
      storage: new DbStorage(userId, this.storageService),
      emailService: this.emailService,
      urlService: this.urlService,
      notificationService: notificationGetter,
      fileRootDir: this.certdConfig.fileRootDir,
      sysInfo,
      serviceGetter: taskServiceGetter,
    });

    const run = async () => {
      try {
        runningTasks.set(historyId, executor);
        await executor.init();
        if (stepId) {
          // 清除该step的状态
          executor.clearLastStatus(stepId);
        }
        const result = await executor.run(historyId, triggerType);

        if (result === ResultType.success) {
          if (isComm()) {
            // 消耗成功次数
            await this.userSuiteService.consumeDeployCount(suite, 1);
          }
        }
      } catch (e) {
        logger.error("执行失败：", e);
        // throw e;
      } finally {
        runningTasks.delete(historyId);
      }
    };

    if (wait) {
      await run();
    } else {
      run();
    }

    return {
      pipelineId: pipeline.id,
      triggerType,
      historyId,
    };
  }

  async cancel(historyId: number) {
    const executor = runningTasks.get(historyId);
    if (executor) {
      await executor.cancel();
    }
    // const entity = await this.historyService.info(historyId);
    // if (entity == null) {
    //   return;
    // }
    // const pipeline: Pipeline = JSON.parse(entity.pipeline);
    // pipeline.status.status = ResultType.canceled;
    // pipeline.status.result = ResultType.canceled;
    // const runtime = new RunHistory(historyId, null, pipeline);
    // await this.saveHistory(runtime);
  }

  private getTriggerType(triggerId, pipeline) {
    let triggerType = "user";
    if (triggerId != null) {
      //如果不是手动触发
      //查找trigger
      const found = this.findTrigger(pipeline, triggerId);
      const key = this.buildCronKey(pipeline.id, triggerId);
      if (!found) {
        //如果没有找到triggerId，说明被用户删掉了，这里再删除一次
        this.cron.remove(key);
        triggerType = null;
      } else {
        logger.info(`timer trigger:${key}, ${found.title}, ${JSON.stringify(found.props)}`);
        triggerType = found.type || "timer";
      }
    }
    return triggerType;
  }

  private buildCronKey(pipelineId, triggerId) {
    return `pipeline.${pipelineId}.trigger.${triggerId}`;
  }

  private findTrigger(pipeline, triggerId) {
    for (const trigger of pipeline.triggers) {
      if (trigger.id === triggerId) {
        return trigger;
      }
    }
    return;
  }

  async getProjectId(pipelineId: number) {
    const pipelineEntity = await this.repository.findOne({
      select: {
        projectId: true,
      },
      where: {
        id: pipelineId,
      },
    });
    if (!pipelineEntity) {
      return null;
    }
    return pipelineEntity.projectId;
  }

  async getUserProjectId(pipelineId: number) {
    const pipelineEntity = await this.repository.findOne({
      select: { userId: true, projectId: true },
      where: { id: pipelineId },
    });
    return pipelineEntity ? { userId: pipelineEntity.userId, projectId: pipelineEntity.projectId } : null;
  }

  private async saveHistory(history: RunHistory) {
    //修改pipeline状态
    const pipelineEntity = new PipelineEntity();
    pipelineEntity.id = parseInt(history.pipeline.id);
    pipelineEntity.status = history.pipeline.status.result + "";
    pipelineEntity.lastHistoryTime = history.pipeline.status.startTime;
    await this.update(pipelineEntity);

    const projectId = await this.getProjectId(pipelineEntity.id);
    pipelineEntity.projectId = projectId;

    const entity: HistoryEntity = new HistoryEntity();
    entity.id = parseInt(history.id);
    entity.userId = history.pipeline.userId;
    entity.status = pipelineEntity.status;
    entity.pipeline = JSON.stringify(history.pipeline);
    entity.pipelineId = parseInt(history.pipeline.id);
    entity.projectId = pipelineEntity.projectId;
    await this.historyService.save(entity);

    const logEntity: HistoryLogEntity = new HistoryLogEntity();
    logEntity.id = entity.id;
    logEntity.userId = entity.userId;
    logEntity.pipelineId = entity.pipelineId;
    logEntity.historyId = entity.id;
    logEntity.logs = JSON.stringify(history.logs);
    logEntity.projectId = pipelineEntity.projectId;
    await this.historyLogService.addOrUpdate(logEntity);
  }

  async count(param: { userId?: any; projectId?: number }) {
    const query: any = {
      userId: param.userId,
      isTemplate: false,
    };
    if (param.projectId != null) {
      query.projectId = param.projectId;
    }
    const count = await this.repository.count({
      where: query,
    });
    return count;
  }

  async statusCount(param: { userId?: any; projectId?: number } = {}) {
    const query: any = {
      userId: param.userId,
      isTemplate: false,
    };
    if (param.projectId != null) {
      query.projectId = param.projectId;
    }
    const statusCount = await this.repository.createQueryBuilder().select("status").addSelect("count(1)", "count").where(query).groupBy("status").getRawMany();
    return statusCount;
  }

  async enableCount(param: { userId?: any; projectId?: number } = {}) {
    const query: any = {
      userId: param.userId,
      isTemplate: false,
    };
    if (param.projectId != null) {
      query.projectId = param.projectId;
    }
    const statusCount = await this.repository.createQueryBuilder().select("disabled").addSelect("count(1)", "count").where(query).groupBy("disabled").getRawMany();
    const result = {
      enabled: 0,
      disabled: 0,
    };
    for (const item of statusCount) {
      result[item.disabled ? "disabled" : "enabled"] = parseInt(item.count);
    }
    return result;
  }

  async latestExpiringList({ userId, projectId }: any) {
    const userProjectQuery = this.buildUserProjectQuery(userId, projectId);
    let list = await this.repository.find({
      select: {
        id: true,
        title: true,
        status: true,
      },
      where: {
        ...userProjectQuery,
        disabled: false,
        isTemplate: false,
      },
    });
    await this.fillLastVars(list);
    list = list.filter(item => {
      return item.lastVars?.certExpiresTime != null;
    });
    list = list.sort((a, b) => {
      return a.lastVars.certExpiresTime - b.lastVars.certExpiresTime;
    });

    return list.slice(0, 5);
  }

  async createCountPerDay(param: { days: number } = { days: 7 }) {
    const todayEnd = dayjs().endOf("day");
    const result = await this.getRepository()
      .createQueryBuilder("main")
      .select(`${this.dbAdapter.date("main.createTime")}  AS date`) // 将UNIX时间戳转换为日期
      .addSelect("COUNT(1) AS count")
      .where({
        // 0点
        createTime: MoreThan(todayEnd.add(-param.days, "day").toDate()),
        isTemplate: false,
      })
      .groupBy("date")
      .getRawMany();

    return result;
  }

  async batchDelete(ids: number[], userId?: number, projectId?: number): Promise<number> {
    if (!isPlus()) {
      throw new NeedVIPException("此功能需要升级Certd专业版");
    }
    if (!ids || ids.length === 0) {
      throw new ValidateException("ids不能为空");
    }
    ids = this.filterIds(ids);

    if (userId && userId > 0) {
      await this.checkUserId(ids, userId);
    }
    if (projectId) {
      await this.checkUserId(ids, projectId, "projectId");
    }
    for (const id of ids) {
      await this.delete(id);
    }
    return ids.length;
  }

  async batchUpdateGroup(ids: number[], groupId: number, userId: any, projectId?: number): Promise<number> {
    if (!isPlus()) {
      throw new NeedVIPException("此功能需要升级Certd专业版");
    }
    const query: any = {};
    if (userId && userId > 0) {
      query.userId = userId;
    }
    if (projectId) {
      query.projectId = projectId;
    }
    const result = await this.repository.update(
      {
        id: In(ids),
        ...query,
      },
      { groupId }
    );
    return result.affected || 0;
  }

  /**
   * 批量转移到其他项目
   */
  async batchTransfer(ids: number[], fromProjectId: number, projectId: number): Promise<number> {
    if (!isPlus()) {
      throw new NeedVIPException("此功能需要升级Certd专业版");
    }
    if (!isEnterprise()) {
      throw new Error("当前为非企业模式，不允许转移到其他项目");
    }
    if (!projectId || projectId <= 0) {
      throw new Error("projectId不能为空");
    }
    if (!fromProjectId || fromProjectId <= 0) {
      throw new Error("来源项目不能为空");
    }
    const userId = -1; // 强制为-1

    async function eachPluginInputs(pipeline: Pipeline, callback: (pluginInput: Step | AfterTask) => Promise<void>) {
      for (const stage of pipeline.stages) {
        for (const task of stage.tasks) {
          for (const step of task.steps) {
            await callback(step);
          }
        }
      }
      for (const afterTask of pipeline.afterTasks || []) {
        await callback(afterTask);
      }
    }

    const pipelines: { entity: PipelineEntity; pipeline: any }[] = [];
    for (const id of ids) {
      const pipelineEntity = await this.info(id);
      if (!pipelineEntity || pipelineEntity.projectId !== fromProjectId) {
        throw new PermissionException("流水线不属于来源项目");
      }
      pipelines.push({
        entity: pipelineEntity,
        pipeline: JSON.parse(pipelineEntity.content),
      });
    }

    for (const { pipeline } of pipelines) {
      await eachPluginInputs(pipeline, async step => {
        const pluginDefine: any = pluginRegistry.getDefine(step.type);
        if (!pluginDefine) {
          return;
        }
        for (const key in step.input) {
          const value = step.input[key];
          if (!value || value <= 0 || !pluginDefine.input[key]) {
            continue;
          }
          const componentName = pluginDefine.input[key].component?.name;
          if (componentName !== "access-selector" && componentName !== "AccessSelector") {
            continue;
          }
          const access = await this.accessService.info(value);
          if (!access || access.projectId !== fromProjectId) {
            throw new PermissionException("流水线引用的授权不属于来源项目");
          }
        }
      });
    }

    for (const { entity: pipelineEntity, pipeline } of pipelines) {
      if (pipelineEntity.projectId === projectId) {
        logger.info(`流水线:${pipelineEntity.id}已在项目${projectId}中，跳过`);
        continue;
      }

      const entity: any = {
        ...pipelineEntity,
        id: pipelineEntity.id,
        userId: userId,
        projectId: projectId,
        groupId: null,
      };

      pipeline.userId = userId;
      pipeline.projectId = projectId;

      //转移和修改access 和 Notification
      await eachPluginInputs(pipeline, async step => {
        const type = step.type;
        //plugin
        const pluginDefine: any = pluginRegistry.getDefine(type);
        if (pluginDefine) {
          for (const key in step.input) {
            const value = step.input[key];
            if (!value || value <= 0) {
              continue;
            }
            if (!pluginDefine.input[key]) {
              continue;
            }
            const componentName = pluginDefine.input[key].component?.name;
            if (componentName === "access-selector" || componentName === "AccessSelector") {
              //这是一个授权ID属性，检查是否需要转移授权
              const newAccessId = await this.accessService.copyTo(value, projectId);
              step.input[key] = newAccessId;
            }
          }
        }
      });
      (pipeline.notifications = [
        {
          type: "custom",
          when: ["error", "turnToSuccess"],
          notificationId: 0,
          title: "使用默认通知",
          id: nanoid(),
        },
      ]),
        (entity.content = JSON.stringify(pipeline));
      await this.unregisterTriggers(entity.id);
      await this.repository.save(entity);
      await this.save(entity);
    }
    return ids.length;
  }

  async batchUpdateTrigger(ids: number[], trigger: any, userId: any, projectId?: number): Promise<any> {
    if (!isPlus()) {
      throw new NeedVIPException("此功能需要升级Certd专业版");
    }
    //允许管理员修改，userId=null
    const query: any = {};
    if (userId && userId > 0) {
      query.userId = userId;
    }
    if (projectId) {
      query.projectId = projectId;
    }
    const list = await this.find({
      where: {
        id: In(ids),
        ...query,
      },
    });

    const updates: { item: any; pipeline: any }[] = [];
    for (const item of list) {
      const pipeline = JSON.parse(item.content);
      if (trigger.props === false) {
        //清除trigger
        pipeline.triggers = [];
        updates.push({ item, pipeline });
        continue;
      }
      const start = dayjs().format("YYYY-MM-DD") + " " + trigger.randomRange[0];
      let end = dayjs().format("YYYY-MM-DD") + " " + trigger.randomRange[1];
      if (trigger.randomRange[1] < trigger.randomRange[0]) {
        //跨天
        end = dayjs().add(1, "day").format("YYYY-MM-DD") + " " + trigger.randomRange[1];
      }
      const startTime = dayjs(start).valueOf();
      const endTime = dayjs(end).valueOf();
      const triggerConf = cloneDeep(trigger);
      if (trigger.random === true) {
        const randomTime = Math.floor(Math.random() * (endTime - startTime)) + startTime;
        const time = dayjs(randomTime).format(" ss:mm:HH").replaceAll(":", " ").replaceAll(" 0", " ").trim();
        if (trigger.preserveSchedule === true) {
          try {
            pipeline.triggers = applyRandomTimeToTriggers(pipeline.triggers, time, nanoid());
          } catch (e: any) {
            throw new ValidateException(`流水线「${item.title}」无法安全修改定时参数：${e?.message || e}。本次批量操作未执行`);
          }
          updates.push({ item, pipeline });
          continue;
        }
        set(triggerConf, "props.cron", `${time} * * *`);
      }
      delete triggerConf.random;
      delete triggerConf.randomRange;
      delete triggerConf.preserveSchedule;
      pipeline.triggers = [
        {
          id: nanoid(),
          title: "定时触发",
          ...triggerConf,
        },
      ];
      updates.push({ item, pipeline });
    }

    const succeeded: string[] = [];
    const failed: string[] = [];
    for (const update of updates) {
      try {
        await this.doUpdatePipelineJson(update.item, update.pipeline);
        succeeded.push(update.item.title);
      } catch (e: any) {
        failed.push(`${update.item.title}：${e?.message || e}`);
      }
    }
    if (failed.length > 0) {
      throw new ValidateException(
        `批量修改未完全成功（该操作不是数据库事务）：成功 ${succeeded.length} 条${succeeded.length ? `（${succeeded.join("、")}）` : ""}；失败 ${failed.length} 条（${failed.join("；")}）。请刷新后核对`
      );
    }
    return list.length;
  }

  async batchUpdateNotifications(ids: number[], notification: Notification, userId: any, projectId?: number): Promise<number> {
    if (!isPlus()) {
      throw new NeedVIPException("此功能需要升级Certd专业版");
    }
    //允许管理员修改，userId=null
    const query: any = {};
    if (userId && userId > 0) {
      query.userId = userId;
    }
    if (projectId) {
      query.projectId = projectId;
    }
    const list = await this.find({
      where: {
        id: In(ids),
        ...query,
      },
    });

    for (const item of list) {
      const pipeline = JSON.parse(item.content);
      const newNotification = {
        id: nanoid(),
        title: "通知",
        /**
         * type: NotificationType;
         *   when: NotificationWhen[];
         *   options: EmailOptions;
         *   notificationId: number;
         *   title: string;
         *   subType: string;
         */
        type: "other",
        ...notification,
      };
      pipeline.notifications = [newNotification];
      await this.doUpdatePipelineJson(item, pipeline);
    }
    return list.length;
  }

  async batchUpdateCertApplyOptions(ids: number[], options: CertApplyStepInputPatch, userId: any, projectId?: number): Promise<number> {
    if (!isPlus()) {
      throw new NeedVIPException("此功能需要升级Certd专业版");
    }
    const query: any = {};
    if (userId && userId > 0) {
      query.userId = userId;
    }
    if (projectId) {
      query.projectId = projectId;
    }
    const list = await this.find({
      where: {
        id: In(ids),
        ...query,
      },
    });

    for (const item of list) {
      const pipeline = JSON.parse(item.content);
      const updatedCount = updateCertApplyStepInputs(pipeline, options, stepType => {
        const pluginDefine: any = pluginRegistry.getDefine(stepType);
        return pluginDefine?.input;
      });
      if (updatedCount === 0) {
        continue;
      }
      await this.doUpdatePipelineJson(item, pipeline);
    }
    return list.length;
  }

  async batchRerun(ids: number[], force: boolean, userId: any, projectId?: number, failedOnly = false): Promise<number> {
    if (!isPlus()) {
      throw new NeedVIPException("此功能需要升级Certd专业版");
    }
    //允许userId为空，为空则为管理员触发
    if (ids.length === 0) {
      throw new Error("参数错误 ids 不能为空");
    }
    const where: any = {
      id: In(ids),
      userId,
    };
    if (projectId) {
      where.projectId = projectId;
    }
    const list = await this.repository.find({
      select: {
        id: true,
        status: true,
      },
      where: where,
    });

    let targetIds = list.map(item => item.id);
    if (failedOnly) {
      // 仅失败流水线：跳过已成功和正在运行的流水线，避免重复排队
      const needRerun = list.filter(item => {
        return item.status !== ResultType.success && item.status !== ResultType.start;
      });
      targetIds = needRerun.map(item => item.id);
    }

    //异步执行
    this.startBatchRerun(userId, targetIds, force);
    return targetIds.length;
  }

  startBatchRerun(userId: number, ids: number[], force: boolean) {
    for (const id of ids) {
      executorQueue.addTask(userId, {
        task: async () => {
          try {
            let stepId: string;
            if (force) {
              stepId = "ALL";
            }
            await this.run({ id, stepId });
          } catch (e) {
            logger.error(`批量执行流水线${id}失败：`, e);
          }
        },
      });
    }
  }

  async getUserPipelineCount(userId) {
    return await this.repository.count({ where: { userId } });
  }

  async getSimplePipelines(pipelineIds: number[], userId?: number, projectId?: number) {
    const userProjectQuery = this.buildUserProjectQuery(userId, projectId);
    return await this.repository.find({
      select: {
        id: true,
        title: true,
      },
      where: {
        id: In(pipelineIds),
        ...userProjectQuery,
      },
    });
  }

  private async checkUserStatus(userId: number) {
    if (isEnterprise()) {
      //企业模式不检查用户状态，都允许运行流水线
      return;
    }
    const userEntity = await this.userService.info(userId);
    if (userEntity == null) {
      throw new Error("用户不存在");
    }
    if (userEntity.status === 0) {
      const message = `账户${userId}已被禁用，禁止运行流水线`;
      throw new Error(message);
    }
    const sysPublic = await this.sysSettingsService.getPublicSettings();
    if (isPlus() && sysPublic.userValidTimeEnabled === true) {
      //校验用户有效期是否设置
      if (userEntity.validTime != null && userEntity.validTime > 0) {
        if (userEntity.validTime < new Date().getTime()) {
          //用户已过期
          const message = `账户${userId}已过有效期，禁止运行流水线`;
          throw new Error(message);
        }
      }
    }
  }

  async createAutoPipeline(req: { domains: string[]; userId: number; projectId?: number; from: string; applyParams?: CertApplyTemplateParams }) {
    const randomHour = Math.floor(Math.random() * 6);
    const randomMin = Math.floor(Math.random() * 60);
    const randomCron = `0 ${randomMin} ${randomHour} * * *`;

    const applyParams: any = {
      ...req.applyParams,
      domains: req.domains,
    };
    if (!applyParams.challengeType) {
      applyParams.challengeType = "auto";
    }
    const pipeline: any = {
      title: req.domains[0] + `证书自动申请【${req.from ?? "OpenAPI"}】`,
      runnableType: "pipeline",
      triggers: [
        {
          id: nanoid(),
          title: "定时触发",
          props: {
            cron: randomCron,
          },
          type: "timer",
        },
      ],
      notifications: [
        {
          id: nanoid(),
          type: "custom",
          when: ["error", "turnToSuccess", "success"],
          notificationId: 0,
          title: "默认通知",
        },
      ],
      stages: [
        {
          id: nanoid(),
          title: "证书申请阶段",
          maxTaskCount: 1,
          runnableType: "stage",
          tasks: [
            {
              id: nanoid(),
              title: "证书申请任务",
              runnableType: "task",
              steps: [
                {
                  id: nanoid(),
                  title: "申请证书",
                  runnableType: "step",
                  input: {
                    renewDays: 20,
                    sslProvider: "letsencrypt",
                    privateKeyType: "rsa_2048",
                    certProfile: "classic",
                    preferredChain: "ISRG Root X2",
                    useProxy: false,
                    skipLocalVerify: false,
                    maxCheckRetryCount: 6,
                    waitDnsDiffuseTime: 30,
                    pfxArgs: "-macalg SHA1 -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES",
                    successNotify: true,
                    ...applyParams,
                  },
                  strategy: {
                    runStrategy: 0, // 正常执行
                  },
                  type: "CertApply",
                },
              ],
            },
          ],
        },
      ],
    };

    const bean = new PipelineEntity();
    bean.title = pipeline.title;
    bean.content = JSON.stringify(pipeline);
    bean.userId = req.userId;
    bean.status = "none";
    bean.type = "cert_auto";
    bean.disabled = false;
    bean.keepHistoryCount = 100;
    bean.projectId = req.projectId;
    await this.save(bean);

    return bean;
  }

  async getStatus(pipelineId: number) {
    return await this.repository.findOne({
      select: {
        status: true,
        updateTime: true,
      },
      where: {
        id: pipelineId,
      },
    });
  }

  async getPipelineUserId(pipelineId: number) {
    const res = await this.repository.findOne({
      select: {
        userId: true,
      },
      where: {
        id: pipelineId,
      },
    });
    return res?.userId;
  }

  async disabled(id: number, disabled: boolean) {
    await this.repository.update(id, { disabled });
    await this.registerTriggerById(id);
  }

  async refreshWebhookKey(id: number) {
    const webhookKey = await this.genWebhookKey();
    await this.repository.update(id, { webhookKey });
    return webhookKey;
  }
  async genWebhookKey() {
    return utils.id.simpleNanoId(24);
  }
  async triggerByWebhook(webhookKey: string) {
    const pipelineEntity = await this.findOne({
      select: {
        id: true,
        content: true,
      },
      where: {
        webhookKey,
      },
    });
    if (!pipelineEntity) {
      throw new Error("webhookKey不存在");
    }
    const pipeline = JSON.parse(pipelineEntity.content);
    const trigger = pipeline.triggers.find((trigger: any) => trigger.type === "webhook");
    if (!trigger) {
      throw new Error("该流水线的webhook未启用");
    }
    await this.run({ id: pipelineEntity.id, triggerId: trigger.id });
  }
}
