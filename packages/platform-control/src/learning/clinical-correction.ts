/** 结构化纠正是待核实的项目线索。消费岗位取自 Run，不代表提交人的权限；
 *  具体字段、条件和方案版本由人工标注，不用于覆盖工作基线或自动批准规则。 */
import {
  compareClinicalRows, parseClinicalCorrection, type ClinicalCorrection, type ClinicalDelta, type ClinicalRow,
} from '@ec-clinical/platform-knowledge/learning';
import { executionRoleOf } from '../execution-role.js';
import { PlatformError } from '../registry.js';
import { inspectRunScenario } from '../scenarios/scenario-match.js';
import type { RunRecord } from '../store.js';

function roleOf(run: RunRecord): string {
  const role = executionRoleOf(run);
  if (role.kind === 'conflict') throw new PlatformError('CORRECTION_ROLE_MISMATCH');
  if (role.kind !== 'bound') throw new PlatformError('CORRECTION_ROLE_REQUIRED');
  return role.roleId;
}

/** projectId 是控制面从 workspace / work 读出的事实，不能由请求体提供。 */
function correctionContext(run: RunRecord, projectId: string | undefined) {
  if (!run.knowledge?.pluginId || !(run.knowledge.projectId ?? projectId)) {
    throw new PlatformError('CORRECTION_BINDING_REQUIRED');
  }
  if (run.knowledge.projectId !== undefined && projectId !== undefined && run.knowledge.projectId !== projectId) {
    throw new PlatformError('CORRECTION_PROJECT_MISMATCH');
  }
  const scenario = inspectRunScenario(run);
  if (scenario.state === 'INVALID') throw new PlatformError('CORRECTION_SCENARIO_INVALID');
  return { pluginId: run.knowledge.pluginId, roleId: roleOf(run), scenario: scenario.fact?.id };
}

function inputObject(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || 'roleId' in raw) {
    throw new PlatformError('CORRECTION_INPUT_INVALID');
  }
  return raw as Record<string, unknown>;
}

export function bindClinicalCorrection(run: RunRecord, projectId: string | undefined, raw: unknown): ClinicalCorrection {
  const { pluginId, roleId, scenario } = correctionContext(run, projectId);
  let clinical: ClinicalCorrection;
  try {
    clinical = parseClinicalCorrection({ ...inputObject(raw), roleId }, pluginId);
  } catch {
    throw new PlatformError('CORRECTION_INPUT_INVALID');
  }
  if (scenario && clinical.scenario !== scenario) throw new PlatformError('CORRECTION_SCENARIO_MISMATCH');
  return clinical;
}

const MAX_ROWS_PER_SIDE = 500;
export interface ClinicalCorrectionPreview {
  readOnly: true;
  deltas: Array<Extract<ClinicalDelta, { state: 'HOLD' }> |
    { key: string; state: 'REVIEW'; clinical: Omit<ClinicalCorrection, 'roleId'> }>;
}

/** 预览不发事件。所有行都先对照 Run 校验，不能只校验有动作差异的行。 */
export function previewClinicalCorrections(
  run: RunRecord, projectId: string | undefined, raw: unknown,
): ClinicalCorrectionPreview {
  const { pluginId, roleId, scenario } = correctionContext(run, projectId);
  const input = inputObject(raw);
  const { beforeRows, afterRows, reasonCode } = input;
  if (Object.keys(input).some(k => !['beforeRows', 'afterRows', 'reasonCode'].includes(k))
      || !Array.isArray(beforeRows) || !Array.isArray(afterRows) || typeof reasonCode !== 'string') {
    throw new PlatformError('CORRECTION_INPUT_INVALID');
  }
  if (beforeRows.length > MAX_ROWS_PER_SIDE || afterRows.length > MAX_ROWS_PER_SIDE) {
    throw new PlatformError('CORRECTION_ROWS_TOO_LARGE');
  }
  function bindRow(value: unknown): ClinicalRow {
    const row = inputObject(value);
    const scope = inputObject(row.scope);
    if (scenario && scope.scenario !== scenario) throw new PlatformError('CORRECTION_SCENARIO_MISMATCH');
    // 保留全部输入键，交知识域的封闭契约统一核验行、范围、动作及理由码。
    return { ...row, scope: { ...scope, roleId } } as ClinicalRow;
  }
  const before = beforeRows.map(bindRow);
  const after = afterRows.map(bindRow);
  let deltas: ClinicalDelta[];
  try {
    deltas = compareClinicalRows(before, after, pluginId, reasonCode as ClinicalCorrection['reasonCode']);
  } catch {
    throw new PlatformError('CORRECTION_INPUT_INVALID');
  }
  return {
    readOnly: true,
    deltas: deltas.map(delta => {
      if (delta.state === 'HOLD') return delta;
      const { roleId: _boundRole, ...clinical } = delta.clinical;
      return { key: delta.key, state: delta.state, clinical };
    }),
  };
}
