/** 字段证据缺口 → 下一步动作的纯建议：字段来源明确时用获准的抽取工具核验（取第一个获准者）；
 *  别名冲突时不臆测，提出核对依据，或在允许时追加数据库设计师会诊；来源未知或没有可用抽取工具
 *  一律标待补证。只产出建议对象，不执行动作——是否执行由控制面按 proposal-validate 裁决。 */

export type FieldSource = 'explicit' | 'alias-conflict' | 'unknown';

export interface EvidenceActionInput {
  fieldSource: FieldSource;
  extractionTools: readonly string[];
  consultableRoles: readonly string[];
}

export type EvidenceActionSuggestion =
  | { action: 'verify-with-extraction-tool'; toolId: string }
  | { action: 'request-basis-or-consult'; consultRoleId?: string }
  | { action: 'pending-evidence' };

/** 字段来源明确：给第一个获准的抽取工具去核验；没有任何获准抽取工具就不猜，标待补证。 */
const explicitAction = (extractionTools: readonly string[]): EvidenceActionSuggestion => {
  const toolId = extractionTools.find((tool) => tool.trim().length > 0);
  if (toolId === undefined) return { action: 'pending-evidence' };
  return { action: 'verify-with-extraction-tool', toolId };
};

/** 别名冲突：先提出核对依据；允许的角色里有数据库设计师时，追加该会诊选项。 */
const aliasConflictAction = (consultableRoles: readonly string[]): EvidenceActionSuggestion => {
  const consultRoleId = consultableRoles.find((role) => role === 'clinical.dbd');
  if (consultRoleId === undefined) return { action: 'request-basis-or-consult' };
  return { action: 'request-basis-or-consult', consultRoleId };
};

/** 建议字段证据缺口的下一步动作：明确→抽取工具核验，别名冲突→核对依据或数据库设计师会诊，未知→待补证。 */
export function suggestEvidenceAction(input: EvidenceActionInput): EvidenceActionSuggestion {
  if (input.fieldSource === 'explicit') return explicitAction(input.extractionTools);
  if (input.fieldSource === 'alias-conflict') return aliasConflictAction(input.consultableRoles);
  return { action: 'pending-evidence' };
}
