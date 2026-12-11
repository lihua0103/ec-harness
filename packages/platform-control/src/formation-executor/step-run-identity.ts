/** 队形步骤 Run 的身份（step-run-identity）：稳定 runId 的计算与 Run 终态到步骤结局的映射。
 *  稳定 runId 不含冒号、可作 URL 路径段，同一 (formationId, stepId, attempt) 永远得到同一
 *  runId；内核的认领与尝试行仍以 formationId:stepId:attempt 记账（见 formation-ports 的翻译）。 */
import { createHash } from 'node:crypto';
import type { StepOutcome } from '@ec-clinical/platform-runtime';
import type { RunRecord } from '../store.js';
import type { StepRunRequest, StepRunResult } from './formation-executor.js';

/** 用途：按队形步骤请求计算稳定 runId（'fs-' + sha256(formationId:stepId:attempt) 前 32 位
 *  十六进制）；格式过 runtime 的 validRunId（字母数字开头、不含冒号）。入参取请求的三元身份
 *  （完整 StepRunRequest 可直接传入），供认领形 runId 的翻译复用同一公式。
 *  参数：request 为建 Run 请求的步骤三元身份。
 *  返回：稳定 runId 文本。 */
export const formationStepRunId = (
  request: Pick<StepRunRequest, 'formationId' | 'stepId' | 'attempt'>,
): string =>
  `fs-${createHash('sha256')
    .update(`${request.formationId}:${request.stepId}:${request.attempt}`)
    .digest('hex')
    .slice(0, 32)}`;

/** Run 终态到步骤结局的同名映射；任一侧新增取值都会在此处暴露为类型错误。 */
const RUN_STATE_TO_OUTCOME: Readonly<Record<'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN', StepOutcome>> = {
  SUCCEEDED: 'DONE',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  UNKNOWN: 'UNKNOWN',
};

/** 用途：把已到终态的 Run 记录映射成步骤终态结果；非终态返回 undefined。outputRevision 与
 *  artifactDigest 只有能从记录体确实取到时才设置——RunRecord 本身不带这两个事实（工件摘要在
 *  独立的 run_artifacts 表），这里不编造。
 *  参数：record 为运行记录。
 *  返回：步骤终态结果；非终态返回 undefined。 */
export const stepRunResultOf = (record: RunRecord): StepRunResult | undefined => {
  const state = record.snapshot.state;
  if (state !== 'SUCCEEDED' && state !== 'FAILED' && state !== 'CANCELLED' && state !== 'UNKNOWN') {
    return undefined;
  }
  return { outcome: RUN_STATE_TO_OUTCOME[state] };
};
