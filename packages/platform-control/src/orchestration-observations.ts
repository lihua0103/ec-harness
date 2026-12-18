/** 建议只引用当前队形已经完成的观察。逻辑产出沿用计划名称，工件另要求封存回执。 */
import type { OrchestrationPlan } from '@ec-clinical/platform-runtime';
import type { FormationSnapshot } from './formation-store.js';
import { formationStepRunId } from './formation-executor/step-run-identity.js';
import type { PlatformStorePort } from './store.js';

interface Observation {
  stepId: string;
  runId?: string;
  at?: string;
  digest?: string;
}

export function proposalObservations(
  workId: string, plan: OrchestrationPlan, snapshot: FormationSnapshot, target: string,
  store: Pick<PlatformStorePort, 'formationAttemptByRun' | 'runGet' | 'artifacts'>,
  now = Date.now(),
): Map<string, Observation> {
  const known = new Map<string, Observation>();
  const ambiguous = new Set<string>();
  const add = (ref: string, value: Observation) => {
    if (known.has(ref)) ambiguous.add(ref);
    known.set(ref, value);
  };
  const { formation, steps } = snapshot;
  const planned = plan.steps.find(s => s.stepId === target);
  if (!planned || plan.planId !== formation.planId || plan.version !== formation.planVersion
      || (formation.workId && formation.workId !== workId) || formation.cancelRequested
      || !steps.some(s => s.stepId === target && s.roleId === planned.roleId && s.state === 'RUNNING')) return known;
  for (const step of steps) {
    if (step.state !== 'DONE') continue;
    const spec = plan.steps.find(s => s.stepId === step.stepId && s.roleId === step.roleId);
    if (!spec) continue;
    const observation: Observation = { stepId: step.stepId };
    // 持久化队形必须有相符的已结算尝试和同一 Work 的成功 Run。状态摘要只表明逻辑完成，
    // 不足以证明任何工件已封存。已封存工件用真实摘要单独登记，不按文件名推断。
    if (formation.formationId) {
      if (step.formationId !== formation.formationId || !Number.isSafeInteger(step.attempts) || step.attempts < 1) continue;
      const runId = formationStepRunId({ formationId: step.formationId, stepId: step.stepId, attempt: step.attempts });
      const attempt = store.formationAttemptByRun(runId);
      const run = store.runGet(runId);
      if (!attempt || attempt.outcome !== 'DONE' || attempt.stepId !== step.stepId || attempt.attempt !== step.attempts
          || attempt.formationId !== step.formationId || attempt.runId !== runId || !attempt.settledAt
          || !(Date.parse(attempt.claimedAt) <= Date.parse(attempt.settledAt) && Date.parse(attempt.settledAt) <= now)
          || run?.runId !== runId || run.workId !== workId || run.snapshot.state !== 'SUCCEEDED') continue;
      observation.runId = runId;
      observation.at = attempt.settledAt;
      for (const asset of store.artifacts(runId)) {
        if (!asset.sealedAt || !asset.sealedPath || !/^[a-f0-9]{64}$/.test(asset.digest)
            || !(Date.parse(attempt.claimedAt) <= Date.parse(asset.sealedAt) && Date.parse(asset.sealedAt) <= now)) continue;
        add(asset.digest, { ...observation, at: asset.sealedAt, digest: asset.digest });
      }
    }
    add(step.stepId, observation);
    for (const output of spec.outputs) add(output, observation);
  }
  for (const ref of ambiguous) known.delete(ref);
  return known;
}
