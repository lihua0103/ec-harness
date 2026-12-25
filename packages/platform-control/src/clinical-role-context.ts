/** 临床角色 Run 的知识上下文：按控制面已存的 Run 还原岗位归属。 */
import { executionRoleOf } from './execution-role.js';
import { runScenarioOf } from './scenarios/scenario-match.js';
import type { RunRecord } from './store.js';

/** 绑定工件可接受的 Run 源：完整 RunRecord 或只含执行角色/场景判定所需字段的夹具。 */
export type KnowledgeBindingRunSource =
  Pick<RunRecord, 'runId' | 'knowledge' | 'inputManifest'>
  & Partial<Pick<RunRecord, 'workId' | 'context' | 'clinicalRoleSelection'>>
  & {
    roleLensBinding?: { roleId?: string; workId?: string };
    scenario?: unknown;
  };

export interface ClinicalRoleContext { roleId?: string; scenario?: string; roleVersion?: string }

/** 临床角色 Run 的知识上下文：仅临床角色（clinical. 前缀）附带岗位、场景与同岗位版本；
 *  非临床角色、无角色或冲突岗位保持原上下文不变。 */
export function clinicalRoleContextOf(run: KnowledgeBindingRunSource | undefined): ClinicalRoleContext {
  if (!run) return {};
  // 只读取这几个字段：executionRoleOf / runScenarioOf 只访问 KnowledgeBindingRunSource 声明的可选字段。
  const execution = executionRoleOf(run as RunRecord);
  if (execution.kind !== 'bound' || !execution.roleId.startsWith('clinical.')) return {};
  const scenarioId = runScenarioOf(run as RunRecord)?.id;
  const scenario = typeof scenarioId === 'string' ? scenarioId : undefined;
  const roleVersion = run.clinicalRoleSelection?.roles?.find((role) => role.id === execution.roleId)?.version;
  return {
    roleId: execution.roleId,
    ...(scenario !== undefined ? { scenario } : {}),
    ...(roleVersion !== undefined ? { roleVersion } : {}),
  };
}
