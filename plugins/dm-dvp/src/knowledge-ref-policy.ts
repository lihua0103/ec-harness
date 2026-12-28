/** dm-dvp 知识引用按场景强制（docs/KNOWLEDGE-UPGRADE-PLAN-20261221.md ⑥ Phase 0「dm-dvp 引用」行）。
 *  默认口径：所有场景族的物化都必须携带知识引用（knowledgeRef，且必须命中当前 Run 固定快照的 ACTIVE
 *  修订——由 dm_dvp_materialize_card 既有校验兜底）；未携带引用返回 KNOWLEDGE_REF_REQUIRED，不静默放行。
 *  2026-12-27：场景族是开放词表（内置族之外的场景族同样可物化），强制口径按"默认一律要求"覆盖全部族名，
 *  不再依赖内置族清单——新族天然带上知识引用门禁。
 *  兼容开关：部署显式设置 DVP_KNOWLEDGE_REF_ENFORCEMENT=off 时回到旧行为（引用可选）；
 *  其余取值（含未设置）一律按默认强制口径。开关是部署级开关，模型/调用方不得在请求里绕过。 */
import { isCardScenarioFamily } from '@ec-clinical/platform-knowledge/safety';

export const KNOWLEDGE_REF_ENFORCEMENT_FLAG = 'DVP_KNOWLEDGE_REF_ENFORCEMENT';
export const KNOWLEDGE_REF_REQUIRED = 'KNOWLEDGE_REF_REQUIRED';

export function knowledgeRefRequired(
  scenarioFamily: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (env[KNOWLEDGE_REF_ENFORCEMENT_FLAG] === 'off') return false;
  return isCardScenarioFamily(scenarioFamily);
}
