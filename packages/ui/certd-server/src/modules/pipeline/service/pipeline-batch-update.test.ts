import assert from "node:assert/strict";
import { updateCertApplyStepInputs } from "./pipeline-batch-update.js";

describe("pipeline batch update", () => {
  it("updates only cert apply step inputs", () => {
    const pipeline: any = {
      stages: [
        {
          tasks: [
            {
              steps: [
                {
                  type: "CertApply",
                  input: {
                    renewDays: 20,
                    privateKeyType: "rsa_2048",
                    domains: ["example.com"],
                  },
                },
                {
                  type: "DeployToHost",
                  input: {
                    renewDays: 1,
                    privateKeyType: "rsa_1024",
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    const count = updateCertApplyStepInputs(pipeline, {
      renewDays: 10,
      privateKeyType: "ec_256",
    });

    assert.equal(count, 1);
    assert.deepEqual(pipeline.stages[0].tasks[0].steps[0].input, {
      renewDays: 10,
      privateKeyType: "ec_256",
      domains: ["example.com"],
    });
    assert.deepEqual(pipeline.stages[0].tasks[0].steps[1].input, {
      renewDays: 1,
      privateKeyType: "rsa_1024",
    });
  });

  it("does not overwrite fields omitted from the patch", () => {
    const pipeline: any = {
      stages: [
        {
          tasks: [
            {
              steps: [
                {
                  type: "CertApply",
                  input: {
                    renewDays: 20,
                    privateKeyType: "ec_256",
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    updateCertApplyStepInputs(pipeline, {
      renewDays: 15,
    });

    assert.deepEqual(pipeline.stages[0].tasks[0].steps[0].input, {
      renewDays: 15,
      privateKeyType: "ec_256",
    });
  });

  it("updates automatic domain verification, issuer and ACME account", () => {
    const pipeline: any = {
      stages: [
        {
          tasks: [
            {
              steps: [
                {
                  type: "CertApply",
                  input: {
                    challengeType: "dns",
                    sslProvider: "letsencrypt",
                    acmeAccountAccessId: 1,
                    renewDays: 20,
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    updateCertApplyStepInputs(pipeline, {
      challengeType: "auto",
      sslProvider: "google",
      acmeAccountAccessId: 2,
      renewDays: 10,
    });

    assert.deepEqual(pipeline.stages[0].tasks[0].steps[0].input, {
      challengeType: "auto",
      sslProvider: "google",
      acmeAccountAccessId: 2,
      renewDays: 10,
    });
  });

  it("updates uploaded cert pipelines only for fields defined by the plugin", () => {
    const pipeline: any = {
      stages: [
        {
          tasks: [
            {
              steps: [
                {
                  type: "CertApplyUpload",
                  input: {
                    renewDays: 20,
                  },
                },
                {
                  type: "CertApply",
                  input: {
                    renewDays: 20,
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    const inputDefines: Record<string, Record<string, unknown>> = {
      CertApplyUpload: {
        renewDays: {},
      },
      CertApply: {
        renewDays: {},
        privateKeyType: {},
      },
    };

    assert.equal(
      updateCertApplyStepInputs(pipeline, {}, stepType => inputDefines[stepType]),
      0
    );
    assert.equal(
      updateCertApplyStepInputs(
        pipeline,
        {
          renewDays: 12,
          privateKeyType: "ec_256",
        },
        stepType => inputDefines[stepType]
      ),
      2
    );
    assert.deepEqual(pipeline.stages[0].tasks[0].steps[0].input, {
      renewDays: 12,
    });
    assert.deepEqual(pipeline.stages[0].tasks[0].steps[1].input, {
      renewDays: 12,
      privateKeyType: "ec_256",
    });
  });

  it("skips lego cert apply steps", () => {
    const pipeline: any = {
      stages: [
        {
          tasks: [
            {
              steps: [
                {
                  type: "CertApplyLego",
                  input: {
                    renewDays: 20,
                    privateKeyType: "ec256",
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    assert.equal(updateCertApplyStepInputs(pipeline, { renewDays: 12, privateKeyType: "ec_256" }), 0);
    assert.deepEqual(pipeline.stages[0].tasks[0].steps[0].input, {
      renewDays: 20,
      privateKeyType: "ec256",
    });
  });

  describe("切换到 AWS ACM 时写入预验证", () => {
    function createPipeline() {
      return {
        stages: [
          {
            tasks: [
              {
                steps: [
                  {
                    type: "CertApply",
                    input: { challengeType: "dns", sslProvider: "letsencrypt", acmeAccountAccessId: 1, privateKeyType: "ec_256", renewDays: 20 },
                  },
                  {
                    type: "CertApplyLocalCa",
                    input: { challengeType: "auto", sslProvider: "local-ca-1", acmeAccountAccessId: 2, privateKeyType: "rsa_2048", renewDays: 15 },
                  },
                ],
              },
            ],
          },
        ],
      };
    }

    // 与真实插件定义一致：基类证书申请的验证方式包含预验证，本地 CA 的副本不包含
    const inputDefines: Record<string, Record<string, unknown>> = {
      CertApply: {
        challengeType: { component: { options: [{ value: "dns" }, { value: "auto" }, { value: "pre-validated", disabled: true }] } },
        sslProvider: {},
        acmeAccountAccessId: {},
        privateKeyType: {},
        renewDays: {},
      },
      CertApplyLocalCa: {
        challengeType: { component: { options: [{ value: "dns" }, { value: "auto" }] } },
        sslProvider: {},
        acmeAccountAccessId: {},
        privateKeyType: {},
        renewDays: {},
      },
    };

    it("证书申请步骤写入颁发机构、账号与预验证，未填写的私钥算法与更新天数不变", () => {
      const pipeline: any = createPipeline();

      updateCertApplyStepInputs(pipeline, { sslProvider: "awsacm", acmeAccountAccessId: 9, challengeType: "pre-validated" }, stepType => inputDefines[stepType]);

      assert.deepEqual(pipeline.stages[0].tasks[0].steps[0].input, {
        challengeType: "pre-validated",
        sslProvider: "awsacm",
        acmeAccountAccessId: 9,
        privateKeyType: "ec_256",
        renewDays: 20,
      });
    });

    it("本地 CA 证书申请步骤的选项不含预验证时，验证方式保持原值", () => {
      const pipeline: any = createPipeline();

      updateCertApplyStepInputs(pipeline, { sslProvider: "awsacm", acmeAccountAccessId: 9, challengeType: "pre-validated" }, stepType => inputDefines[stepType]);

      assert.equal(pipeline.stages[0].tasks[0].steps[1].input.challengeType, "auto");
    });

    it("自动匹配仍能写入两类步骤", () => {
      const pipeline: any = createPipeline();
      pipeline.stages[0].tasks[0].steps[1].input.challengeType = "dns";

      updateCertApplyStepInputs(pipeline, { challengeType: "auto" }, stepType => inputDefines[stepType]);

      assert.equal(pipeline.stages[0].tasks[0].steps[0].input.challengeType, "auto");
      assert.equal(pipeline.stages[0].tasks[0].steps[1].input.challengeType, "auto");
    });
  });
});
