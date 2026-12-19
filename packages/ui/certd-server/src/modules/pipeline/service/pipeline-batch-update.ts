export type CertApplyStepInputPatch = {
  challengeType?: "auto" | "pre-validated";
  sslProvider?: string;
  acmeAccountAccessId?: number;
  renewDays?: number;
  privateKeyType?: string;
  successNotify?: boolean;
};

export type GetStepInputDefine = (stepType: string) => Record<string, unknown> | undefined;

function isCertApplyStep(step: any) {
  return typeof step?.type === "string" && step.type !== "CertApplyLego" && step.type.startsWith("CertApply");
}

function hasPatchValue(patch: CertApplyStepInputPatch, key: keyof CertApplyStepInputPatch) {
  return Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== undefined;
}

function hasInputDefine(inputDefine: Record<string, unknown> | undefined, key: keyof CertApplyStepInputPatch) {
  return inputDefine == null || Object.prototype.hasOwnProperty.call(inputDefine, key);
}

/**
 * 验证方式只写入提供该取值的步骤：例如本地 CA 的选项副本不含预验证，写入后每次运行都会被服务端拒绝
 */
function isChallengeTypeOffered(inputDefine: Record<string, unknown> | undefined, challengeType: string) {
  const options = (inputDefine?.challengeType as any)?.component?.options;
  if (!Array.isArray(options)) {
    return true;
  }
  return options.some((item: any) => item?.value === challengeType);
}

function applyPatchFields(target: Record<string, unknown>, patch: CertApplyStepInputPatch, inputDefine: Record<string, unknown> | undefined, fields: (keyof CertApplyStepInputPatch)[]) {
  let changed = false;
  for (const field of fields) {
    if (!hasPatchValue(patch, field) || !hasInputDefine(inputDefine, field)) {
      continue;
    }
    if (field === "challengeType" && !isChallengeTypeOffered(inputDefine, patch.challengeType)) {
      continue;
    }
    target[field] = patch[field];
    changed = true;
  }
  return changed;
}

export function updateCertApplyStepInputs(pipeline: any, patch: CertApplyStepInputPatch, getStepInputDefine?: GetStepInputDefine) {
  const fields: (keyof CertApplyStepInputPatch)[] = ["challengeType", "sslProvider", "acmeAccountAccessId", "renewDays", "privateKeyType", "successNotify"];
  let count = 0;
  for (const stage of pipeline?.stages || []) {
    for (const task of stage?.tasks || []) {
      for (const step of task?.steps || []) {
        if (!isCertApplyStep(step)) {
          continue;
        }
        const inputDefine = getStepInputDefine?.(step.type);
        if (step.input == null) {
          step.input = {};
        }
        if (!applyPatchFields(step.input, patch, inputDefine, fields)) {
          continue;
        }
        count++;
      }
    }
  }
  return count;
}
