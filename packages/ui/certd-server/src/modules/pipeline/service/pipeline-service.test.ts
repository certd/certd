import assert from "node:assert/strict";
import esmock from "esmock";
import { AccessEntity, executorQueue, ValidateException } from "@certd/lib-server";
import { PipelineEntity } from "../entity/pipeline.js";
import { HistoryEntity } from "../entity/history.js";
import { HistoryLogEntity } from "../entity/history-log.js";
import { SiteInfoEntity } from "../../monitor/entity/site-info.js";
import { SiteIpEntity } from "../../monitor/entity/site-ip.js";
import { JobHistoryEntity } from "../../monitor/entity/job-history.js";
import { CertInfoEntity } from "../../monitor/entity/cert-info.js";
import { PipelineService } from "./pipeline-service.js";

describe("PipelineService", () => {
  it("keeps selected users, the caller, enterprise data, and system data during user-data cleanup", async () => {
    const service = new PipelineService();
    const deleteQueries: Array<{ entity: string; where: any }> = [];
    const cleanedPipelineFiles: number[] = [];
    const cancelledHistoryIds: number[] = [];
    let pipelineUserQuery: any;
    let siteUserQuery: any;
    let activeHistoryUserQuery: any;
    let retainedHistoryUserQuery: any;
    const manager = {
      getRepository(entity: any) {
        return {
          async find(options: any) {
            if (entity === PipelineEntity) {
              pipelineUserQuery = options.where.userId;
              return [{ id: 55 }];
            }
            if (entity === SiteInfoEntity) {
              siteUserQuery = options.where.userId;
              return [];
            }
            if (entity === HistoryEntity) {
              retainedHistoryUserQuery = options.where.userId;
              return [];
            }
            return [];
          },
          async delete(where: any) {
            deleteQueries.push({ entity: entity.name, where });
          },
        };
      },
    };

    service.transaction = async callback => await callback(manager as any);
    service.cron = { queue: [], remove() {} } as any;
    service.historyService = {
      async find(options: any) {
        activeHistoryUserQuery = options.where.userId;
        return [{ id: 91 }];
      },
      deleteFilesByPipelineId(id: number) {
        cleanedPipelineFiles.push(id);
      },
    } as any;
    service.siteInfoService = {
      clearSiteMonitorJob() {},
    } as any;
    service.cancel = async (historyId: number) => {
      cancelledHistoryIds.push(historyId);
    };

    await service.deleteUserData({ keepUserIds: [22, 22, 1], currentUserId: 1 });

    assert.deepEqual(cleanedPipelineFiles, [55]);
    assert.deepEqual(cancelledHistoryIds, [91]);
    for (const userQuery of [pipelineUserQuery, siteUserQuery, activeHistoryUserQuery, ...deleteQueries.filter(item => item.where.userId).map(item => item.where.userId)]) {
      assert.equal(userQuery.type, "and");
      const [positiveUserIds, excludedIds] = userQuery.value;
      assert.equal(positiveUserIds.type, "moreThan");
      assert.equal(positiveUserIds.value, 0);
      assert.equal(excludedIds.type, "not");
      assert.equal(excludedIds.child.type, "in");
      assert.deepEqual(excludedIds.child.value, [22, 1, -1, 0]);
    }
    assert.equal(retainedHistoryUserQuery.type, "in");
    assert.deepEqual(retainedHistoryUserQuery.value, [22, 1, -1, 0]);
    const userOwnedTables = deleteQueries.filter(item => item.where.userId).map(item => item.entity);
    assert.deepEqual(
      Array.from(new Set(userOwnedTables)).sort(),
      [AccessEntity, CertInfoEntity, HistoryEntity, HistoryLogEntity, JobHistoryEntity, PipelineEntity, SiteInfoEntity, SiteIpEntity].map(entity => entity.name).sort()
    );
  });

  it("rejects invalid user ids before starting user-data cleanup", async () => {
    const service = new PipelineService();
    let repositoryRead = false;
    service.repository = {
      async find() {
        repositoryRead = true;
        return [];
      },
    } as any;

    await assert.rejects(() => service.deleteUserData({ keepUserIds: [0, -1, 2.5] as any, currentUserId: 1 }), /保留用户ID/);
    assert.equal(repositoryRead, false);
  });

  it("preserves files for a pipeline that still has a retained user history", async () => {
    const service = new PipelineService();
    const cleanedPipelineFiles: number[] = [];
    const manager = {
      getRepository(entity: any) {
        return {
          async find() {
            if (entity === PipelineEntity) {
              return [{ id: 55 }];
            }
            if (entity === HistoryEntity) {
              return [{ pipelineId: 55 }];
            }
            return [];
          },
          async delete() {},
        };
      },
    };

    service.transaction = async callback => await callback(manager as any);
    service.cron = { queue: [], remove() {} } as any;
    service.historyService = {
      async find() {
        return [];
      },
      deleteFilesByPipelineId(id: number) {
        cleanedPipelineFiles.push(id);
      },
    } as any;
    service.siteInfoService = { clearSiteMonitorJob() {} } as any;

    await service.deleteUserData({ keepUserIds: [22], currentUserId: 1 });

    assert.deepEqual(cleanedPipelineFiles, []);
  });

  it("blocks a pipeline when a matching security ban exists", async () => {
    const service = new PipelineService();
    let banQuery: any;
    service.securityBanService = {
      async isBlocked(query: any) {
        banQuery = query;
        return true;
      },
    } as any;
    const entity = new PipelineEntity();
    entity.id = 42;
    entity.userId = 17;

    await assert.rejects(() => service.beforeCheck(entity), /禁止运行/);
    assert.deepEqual(banQuery, { userId: 17, pipelineIds: [42], scope: "pipeline" });
  });

  for (const stepId of [undefined, "ALL"]) {
    it(`returns the original precheck error to manual triggers with stepId=${stepId}`, async () => {
      const service = new PipelineService();
      const error = new ValidateException("部署次数不足");
      let historyStarted = false;
      const entity = new PipelineEntity();
      entity.id = 1;
      service.info = async () => entity;
      service.beforeCheck = async () => {
        throw error;
      };
      service.historyService = {
        async start() {
          historyStarted = true;
        },
      } as any;

      await assert.rejects(
        () => service.trigger(entity.id, stepId),
        (e: unknown) => e === error
      );
      assert.equal(historyStarted, false);
    });
  }

  it("rejects a missing pipeline before checking or starting it", async () => {
    const service = new PipelineService();
    service.info = async () => null;
    await assert.rejects(() => service.run({ id: 42 }), /流水线42不存在/);
  });

  it("rejects a transfer when any pipeline is outside the source project", async () => {
    const { PipelineService: EnterprisePipelineService } = await esmock("./pipeline-service.js", {
      "@certd/plus-core": { isPlus: () => true },
      "@certd/lib-server": { isEnterprise: () => true },
    });
    const service = new EnterprisePipelineService();
    const pipeline = new PipelineEntity();
    pipeline.id = 42;
    pipeline.projectId = 99;
    pipeline.content = JSON.stringify({ stages: [] });
    service.info = async () => pipeline;

    await assert.rejects(() => service.batchTransfer([42], 10, 11), /来源项目/);
  });

  it("rejects copying an access credential that belongs to another project", async () => {
    const { PipelineService: EnterprisePipelineService } = await esmock("./pipeline-service.js", {
      "@certd/plus-core": { isPlus: () => true },
      "@certd/lib-server": { isEnterprise: () => true },
      "@certd/pipeline": {
        pluginRegistry: {
          getDefine: () => ({ input: { accessId: { component: { name: "access-selector" } } } }),
        },
      },
    });
    const service = new EnterprisePipelineService();
    const pipeline = new PipelineEntity();
    pipeline.id = 42;
    pipeline.projectId = 10;
    pipeline.content = JSON.stringify({
      stages: [{ tasks: [{ steps: [{ type: "test-plugin", input: { accessId: 99 } }] }] }],
    });
    service.info = async () => pipeline;
    let copyCalled = false;
    service.accessService = {
      async info() {
        return { id: 99, projectId: 11 };
      },
      async copyTo() {
        copyCalled = true;
        return 100;
      },
    } as any;

    await assert.rejects(() => service.batchTransfer([42], 10, 12), /授权不属于来源项目/);
    assert.equal(copyCalled, false);
  });

  it("rejects an after-task that references an access credential from another project", async () => {
    const { PipelineService: EnterprisePipelineService } = await esmock("./pipeline-service.js", {
      "@certd/plus-core": { isPlus: () => true },
      "@certd/lib-server": { isEnterprise: () => true },
      "@certd/pipeline": {
        pluginRegistry: {
          getDefine: () => ({ input: { accessId: { component: { name: "access-selector" } } } }),
        },
      },
    });
    const service = new EnterprisePipelineService();
    const pipeline = new PipelineEntity();
    pipeline.id = 42;
    pipeline.projectId = 10;
    pipeline.content = JSON.stringify({
      stages: [],
      afterTasks: [{ id: "after1", type: "test-plugin", input: { accessId: 99 } }],
    });
    service.info = async () => pipeline;
    service.accessService = {
      async info() {
        return { id: 99, projectId: 11 };
      },
      async copyTo() {
        throw new Error("copyTo must not run for a foreign credential");
      },
    } as any;

    await assert.rejects(() => service.batchTransfer([42], 10, 12), /授权不属于来源项目/);
  });

  it("copies an after-task access credential when transferring its pipeline", async () => {
    const { PipelineService: EnterprisePipelineService } = await esmock("./pipeline-service.js", {
      "@certd/plus-core": { isPlus: () => true },
      "@certd/lib-server": { isEnterprise: () => true },
      "@certd/pipeline": {
        pluginRegistry: {
          getDefine: () => ({ input: { accessId: { component: { name: "access-selector" } } } }),
        },
      },
    });
    const service = new EnterprisePipelineService();
    const pipeline = new PipelineEntity();
    pipeline.id = 42;
    pipeline.projectId = 10;
    pipeline.content = JSON.stringify({
      stages: [],
      afterTasks: [{ id: "after1", type: "test-plugin", input: { accessId: 99 } }],
    });
    service.info = async () => pipeline;
    service.accessService = {
      async info() {
        return { id: 99, projectId: 10 };
      },
      async copyTo() {
        return 100;
      },
    } as any;
    let savedEntity: PipelineEntity | null = null;
    service.repository = {
      async save(entity: PipelineEntity) {
        savedEntity = entity;
        return entity;
      },
    } as any;
    service.unregisterTriggers = async () => {};
    service.save = async () => 1;

    await service.batchTransfer([42], 10, 12);

    assert.ok(savedEntity);
    assert.equal(JSON.parse(savedEntity.content).afterTasks[0].input.accessId, 100);
  });

  for (const wait of [true, false]) {
    it(`returns execution metadata and waits only for run (wait=${wait})`, async () => {
      let finishExecution: () => void;
      let startExecution: () => void;
      let clearedStepId: string;
      const completed = new Promise<void>(resolve => {
        finishExecution = resolve;
      });
      const started = new Promise<void>(resolve => {
        startExecution = resolve;
      });
      const { PipelineService: MockedPipelineService } = await esmock("./pipeline-service.js", {
        "@certd/plus-core": { isComm: () => false },
        "@certd/pipeline": {
          Executor: class {
            async init() {}
            clearLastStatus(stepId: string) {
              clearedStepId = stepId;
            }
            async run(historyId: number, triggerType: string) {
              assert.equal(historyId, 12);
              assert.equal(triggerType, "user");
              startExecution();
              await completed;
            }
          },
        },
      });
      const service = new MockedPipelineService();
      service.info = async () => ({ id: 42, content: JSON.stringify({ stages: [{ id: "stage1", tasks: [] }] }) });
      service.beforeCheck = async () => ({});
      service.historyService = { start: async () => 12 };
      service.userSettingsService = { incrementStatistic: async () => {} };
      service.taskServiceBuilder = { create: () => ({ get: async () => ({}) }) };
      service.certdConfig = { fileRootDir: "unused" };
      let execution: Promise<unknown>;
      if (wait) {
        execution = service.run({ id: 42, stepId: "ALL" });
      } else {
        execution = service.trigger(42, "ALL");
      }
      let returned = false;
      const pending = execution.then(result => {
        returned = true;
        return result;
      });
      try {
        await started;
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(returned, !wait);
        assert.equal(clearedStepId, "ALL");
      } finally {
        finishExecution();
      }
      assert.deepEqual(await pending, { pipelineId: 42, triggerType: "user", historyId: 12 });
    });
  }

  it("propagates precheck errors to automatic callers without starting a run", async () => {
    const service = new PipelineService();
    const error = new Error("部署次数不足");
    let historyStarted = false;

    service.beforeCheck = async () => {
      throw error;
    };
    service.userService = {
      async isAdmin() {
        return false;
      },
    } as any;
    service.historyService = {
      async start() {
        historyStarted = true;
        throw new Error("history should not start");
      },
    } as any;

    const entity = new PipelineEntity();
    entity.id = 1;
    entity.userId = 1;
    entity.projectId = 0;
    entity.content = JSON.stringify({
      stages: [{ id: "stage1", tasks: [] }],
      triggers: [],
    });

    service.info = async () => entity;
    await assert.rejects(
      () => service.run({ id: entity.id, triggerId: "timer1", stepId: "ALL" }),
      (e: unknown) => e === error
    );

    assert.equal(historyStarted, false);
  });

  for (const force of [false, true]) {
    it(`handles individual batch run errors with force=${force}`, async () => {
      const service = new PipelineService();
      const tasks: { task: () => Promise<void> }[] = [];
      const calls: { id: number; stepId?: string }[] = [];
      service.run = async req => {
        calls.push(req);
        if (req.id === 1) {
          throw new Error("部署次数不足");
        }
        return { pipelineId: req.id, triggerType: "user", historyId: 2 };
      };
      const originalAddTask = executorQueue.addTask;
      executorQueue.addTask = (_userId, task) => {
        tasks.push(task);
      };
      try {
        service.startBatchRerun(17, [1, 2], force);
      } finally {
        executorQueue.addTask = originalAddTask;
      }

      assert.equal(tasks.length, 2);
      for (const task of tasks) {
        await assert.doesNotReject(() => task.task());
      }
      let stepId: string;
      if (force) {
        stepId = "ALL";
      }
      assert.deepEqual(calls, [
        { id: 1, stepId },
        { id: 2, stepId },
      ]);
    });
  }

  it("filters pipeline ids by certificate remaining days", async () => {
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const service = new PipelineService();
    service.repository = {
      async find(options: any) {
        assert.deepEqual(options.where, { userId: 17 });
        return [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }];
      },
    } as any;
    service.storageService = {
      async findPipelineVars(ids: number[]) {
        assert.deepEqual(ids, [1, 2, 3, 4, 5]);
        return [
          { namespace: "1", value: JSON.stringify({ value: { certExpiresTime: now + 10 * day } }) },
          { namespace: "2", value: JSON.stringify({ value: { certExpiresTime: now + 20 * day } }) },
          { namespace: "3", value: JSON.stringify({ value: { certExpiresTime: now + 45 * day } }) },
          { namespace: "4", value: JSON.stringify({ value: { certExpiresTime: now - 2 * day } }) },
          { namespace: "5", value: JSON.stringify({ value: { certDomains: ["example.com"] } }) },
          { namespace: "6", value: "not-json" },
        ];
      },
    } as any;

    assert.deepEqual(await (service as any).findPipelineIdsByRemainDays({ userId: 17 }, 15), [1, 4]);
    assert.deepEqual(await (service as any).findPipelineIdsByRemainDays({ userId: 17 }, 30), [1, 2, 4]);
    assert.deepEqual(await (service as any).findPipelineIdsByRemainDays({ userId: 17 }, 60), [1, 2, 3, 4]);
  });

  it("getCronNextTimes returns empty list for invalid cron such as Feb 31", () => {
    const service = new PipelineService();
    //2月31号：cron-parser会抛 Invalid explicit day of month definition
    const nextTimes = service.getCronNextTimes("0 0 0 31 2 *", 1);
    assert.deepEqual(nextTimes, []);
  });

  it("getCronNextTimes returns next time for valid cron", () => {
    const service = new PipelineService();
    //1月31号是合法日期
    const nextTimes = service.getCronNextTimes("0 0 0 31 1 *", 1);
    assert.equal(nextTimes.length, 1);
  });

  it("checkTriggers throws ValidateException for invalid cron such as Feb 31", () => {
    const service = new PipelineService();
    const pipeline: any = {
      triggers: [{ id: "t1", type: "timer", props: { cron: "0 0 0 31 2 *" } }],
    };
    assert.throws(
      () => (service as any).checkTriggers(pipeline),
      (e: any) => e instanceof ValidateException
    );
  });

  it("checkTriggers ignores non-timer triggers and empty cron", () => {
    const service = new PipelineService();
    const pipeline: any = {
      triggers: [
        { id: "t1", type: "webhook", props: { url: "http://example.com" } },
        { id: "t2", type: "timer", props: {} },
      ],
    };
    assert.doesNotThrow(() => (service as any).checkTriggers(pipeline));
  });

  it("checkTriggers passes for valid cron", () => {
    const service = new PipelineService();
    const pipeline: any = {
      triggers: [
        { id: "t1", type: "timer", props: { cron: "0 0 0 31 1 *" } },
        { id: "t2", type: "timer", props: { cron: "0 0 0 * * *" } },
      ],
    };
    assert.doesNotThrow(() => (service as any).checkTriggers(pipeline));
  });

  describe("registerCron normalizes every-minute cron like the client editor does", () => {
    function createService() {
      const service = new PipelineService();
      const registered: any[] = [];
      service.cron = {
        remove() {},
        register(req: any) {
          registered.push(req);
        },
        getTaskSize() {
          return registered.length;
        },
      } as any;
      return { service, registered };
    }

    it('normalizes "* * 15 * *" to "0 0 15 * *" without eating the first digit of the day field', () => {
      //与客户端 cron-editor 的归一化结果保持一致：分钟与小时均为 * 时，置为 0 0，其余字段原样保留
      const { service, registered } = createService();
      service.registerCron(1, 1, { id: "t1", type: "timer", props: { cron: "* * 15 * *" } });
      assert.equal(registered.length, 1);
      assert.equal(registered[0].cron, "0 0 15 * *");
    });

    it('keeps registration for "* * 1 * *" (single-digit day must not be dropped)', () => {
      const { service, registered } = createService();
      service.registerCron(1, 1, { id: "t1", type: "timer", props: { cron: "* * 1 * *" } });
      assert.equal(registered.length, 1);
      assert.equal(registered[0].cron, "0 0 1 * *");
    });

    it('normalizes "* * * * *" to "0 0 * * *"', () => {
      const { service, registered } = createService();
      service.registerCron(1, 1, { id: "t1", type: "timer", props: { cron: "* * * * *" } });
      assert.equal(registered.length, 1);
      assert.equal(registered[0].cron, "0 0 * * *");
    });

    it('keeps the existing correct normalization for "* 12 * * *"', () => {
      const { service, registered } = createService();
      service.registerCron(1, 1, { id: "t1", type: "timer", props: { cron: "* 12 * * *" } });
      assert.equal(registered.length, 1);
      assert.equal(registered[0].cron, "0 12 * * *");
    });
  });
});
