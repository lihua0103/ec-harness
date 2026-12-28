/** R1-A2 已计划医学/统计供稿降级保护（§9 纯函数小模块，无 IO、无存储、不抛错）。
 *
 *  只认本轮权威队形视图（GET /works/:id/formation 返回的 FormationView，见
 *  packages/platform-control/src/formation-executor/formation-view.ts:29-39）内证据：
 *  degradations[].fromRoleId 与 steps 的 kind/roleId/state/degradedTo；
 *  不按候选数量、manifest 自报角色或猜测的 stepId 命名推断。
 *
 *  判定（步骤行与降级记录双向核）：
 *  - clinical.medical / clinical.stats 的贡献步骤（kind==='contribution'；kind 缺失/非法按
 *    保守可能是贡献处理，显式非 contribution 的字符串 kind 不算贡献）未以 DONE 终态完成
 *    （DEGRADED/SKIPPED/FAILED/CANCELLED/PENDING/RUNNING/UNKNOWN 等一律非完成）→ 阻断该角色；
 *  - degradations[] 存在 fromRoleId 命中该角色的记录且该角色存在非 DONE 步骤行 → 阻断该角色；
 *  - 补位不认作原岗：degradedTo 指向其他角色号不解除阻断，阻断只看原岗步骤行与降级记录；
 *  - 证据矛盾/行映射断裂保守拒（INDETERMINATE）：降级记录命中但该角色无步骤行（映射断裂），
 *    或降级记录命中而该角色步骤行全 DONE（记录与步骤矛盾），或 view/steps/degradations
 *    形状非法、步骤行缺 roleId/state、降级项缺合法 fromRoleId；
 *  - 未计划不强制：视图内该角色既无步骤行也无降级记录 → 正常轮放行（PASS）。
 *  degradations 字段缺失按无降级记录处理：视图契约（formation-view.ts:97-100）恒含该字段，
 *  缺失仅见于旧夹具/旧端点；缺失本身不构成矛盾，步骤行方向仍独立生效。
 *
 *  返回 { verdict, code, blockedRoles, reasons }：verdict ∈ PASS/BLOCKED/INDETERMINATE；
 *  code 为 null 或 MEDSTAT_PLANNED_FEED_DEGRADED / MEDSTAT_PLANNED_FEED_EVIDENCE_INVALID。
 *  调用方（project.mjs）在 BLOCKED/INDETERMINATE 时不得发起任何激活 POST，激活保持 0 次。 */

export const PLANNED_FEED_ROLES = Object.freeze(['clinical.medical', 'clinical.stats']);
export const MEDSTAT_PLANNED_FEED_DEGRADED = 'MEDSTAT_PLANNED_FEED_DEGRADED';
export const MEDSTAT_PLANNED_FEED_EVIDENCE_INVALID = 'MEDSTAT_PLANNED_FEED_EVIDENCE_INVALID';

const CONTRIBUTION_KIND = 'contribution';
const COMPLETED_STATE = 'DONE';

const nonEmptyText = (value) => typeof value === 'string' && value.trim().length > 0;

/** 显式非贡献 kind（非空字符串且不是 contribution）不算贡献；缺失/空/非字符串保守按可能是贡献。 */
function contributionLike(kind) {
  if (typeof kind === 'string' && kind.trim().length > 0) return kind === CONTRIBUTION_KIND;
  return true;
}

function invalidEvidence(reason) {
  return {
    verdict: 'INDETERMINATE',
    code: MEDSTAT_PLANNED_FEED_EVIDENCE_INVALID,
    blockedRoles: [],
    reasons: [reason],
  };
}

export function guardPlannedFeedDegradation(view, { plannedRoles = PLANNED_FEED_ROLES } = {}) {
  if (!view || typeof view !== 'object' || Array.isArray(view)) {
    return invalidEvidence('队形视图缺失或非对象');
  }
  if (!Array.isArray(view.steps)) {
    return invalidEvidence('队形视图缺 steps 数组');
  }
  for (const step of view.steps) {
    if (!step || typeof step !== 'object' || Array.isArray(step)
      || !nonEmptyText(step.roleId) || !nonEmptyText(step.state)) {
      return invalidEvidence('步骤行缺 roleId/state，形状非法');
    }
  }
  let degradationRecords = [];
  if (view.degradations !== undefined && view.degradations !== null) {
    if (!Array.isArray(view.degradations)) return invalidEvidence('degradations 存在但非数组');
    for (const record of view.degradations) {
      if (!record || typeof record !== 'object' || Array.isArray(record) || !nonEmptyText(record.fromRoleId)) {
        return invalidEvidence('降级记录缺合法 fromRoleId，形状非法');
      }
    }
    degradationRecords = view.degradations;
  }
  const stepRowsByRole = new Map();
  for (const step of view.steps) {
    const list = stepRowsByRole.get(step.roleId) ?? [];
    list.push(step);
    stepRowsByRole.set(step.roleId, list);
  }
  const degradationRoles = new Set(degradationRecords.map((record) => record.fromRoleId));
  const blockedRoles = [];
  const reasons = [];
  for (const role of plannedRoles) {
    const rows = stepRowsByRole.get(role) ?? [];
    const incomplete = rows.find((step) => contributionLike(step.kind) && step.state !== COMPLETED_STATE);
    if (incomplete !== undefined) {
      blockedRoles.push(role);
      const degradedTo = nonEmptyText(incomplete.degradedTo) ? ` degradedTo=${incomplete.degradedTo}` : '';
      reasons.push(`${role} 贡献步骤未完成（state=${incomplete.state}${degradedTo}，补位不认作原岗完成）`);
      continue;
    }
    if (!degradationRoles.has(role)) continue;
    if (rows.length === 0) {
      blockedRoles.push(role);
      return {
        verdict: 'INDETERMINATE',
        code: MEDSTAT_PLANNED_FEED_EVIDENCE_INVALID,
        blockedRoles,
        reasons: [...reasons, `${role} 降级记录命中但视图无该角色步骤行（行映射断裂）`],
      };
    }
    const allDone = rows.every((step) => step.state === COMPLETED_STATE);
    if (allDone) {
      blockedRoles.push(role);
      return {
        verdict: 'INDETERMINATE',
        code: MEDSTAT_PLANNED_FEED_EVIDENCE_INVALID,
        blockedRoles,
        reasons: [...reasons, `${role} 降级记录与全 DONE 步骤行矛盾，保守待裁`],
      };
    }
    blockedRoles.push(role);
    reasons.push(`${role} 降级记录命中（fromRoleId）且存在非 DONE 步骤行`);
  }
  if (blockedRoles.length === 0) {
    return { verdict: 'PASS', code: null, blockedRoles: [], reasons: [] };
  }
  return { verdict: 'BLOCKED', code: MEDSTAT_PLANNED_FEED_DEGRADED, blockedRoles, reasons };
}

export const CONTRIBUTION_EVIDENCE_UNAVAILABLE = 'CONTRIBUTION_EVIDENCE_UNAVAILABLE';
export const CONTRIBUTION_EVIDENCE_MISMATCH = 'CONTRIBUTION_EVIDENCE_MISMATCH';

const EVIDENCE_OK_CODE = 'CONTRIBUTION_EVIDENCE_OK';
const EVIDENCE_KEY_MATCH_FIELDS = ['scenarioId', 'planId', 'planVersion', 'formationId'];
const EVIDENCE_PASS_VERDICTS = ['CONTRIBUTED', 'UNPLANNED'];
/** 服务端证据判定码封闭枚举（contribution-evidence.ts:38-49 同源）；未知码不透传，折入 MISMATCH。 */
const EVIDENCE_SERVER_CODES = new Set([
  'CONTRIBUTION_EVIDENCE_OK',
  'CONTRIBUTION_EVIDENCE_INVALID_SHAPE',
  'CONTRIBUTION_EVIDENCE_PLAN_MISSING',
  'CONTRIBUTION_EVIDENCE_PLAN_MISMATCH',
  'CONTRIBUTION_EVIDENCE_STEP_MISSING',
  'CONTRIBUTION_EVIDENCE_STEP_DEGRADED',
  'CONTRIBUTION_EVIDENCE_STEP_NOT_DONE',
  'CONTRIBUTION_EVIDENCE_RUN_MISSING',
  'CONTRIBUTION_EVIDENCE_QUERY_FAILED',
  'CONTRIBUTION_EVIDENCE_NO_VALID_CANDIDATE',
  'CONTRIBUTION_EVIDENCE_DRIFT',
]);
const evidenceCodeOf = (value) => (EVIDENCE_SERVER_CODES.has(value) ? value : CONTRIBUTION_EVIDENCE_MISMATCH);

function evidenceGate(verdict, code, blockedRoles, reasons, roles = []) {
  return {
    verdict,
    code,
    blockedRoles: Object.freeze([...blockedRoles]),
    reasons: Object.freeze([...reasons]),
    roles: Object.freeze(roles),
  };
}

/** KENG-01 正式供稿证据门（R1-A2/B）：对 GET /works/:workId/formation/contribution-evidence 的
 *  权威响应做本地对齐判定（§9 纯函数，无 IO、无存储、不抛错）。本地降级预检
 *  （guardPlannedFeedDegradation）保留，但本地 PASS 不单独放行：激活必须以本判定 PASS 为前置。
 *  端点不可得/HTTP 失败/响应非法、标识不一致、未知或重复角色、不可放行行一律不得当零差异，
 *  只透传固定安全码，不回显底层错误文本。判定：
 *  - 响应缺失或 HTTP 非 2xx/响应体非对象 → INDETERMINATE + CONTRIBUTION_EVIDENCE_UNAVAILABLE；
 *  - ok!==true → BLOCKED，code 取响应固定码（非法回退 UNAVAILABLE），blockedRoles 取 roles 内
 *    verdict==='BLOCKED' 的 roleId（取不到则全部计划角色）；
 *  - ok===true 但 code!=='CONTRIBUTION_EVIDENCE_OK' → INDETERMINATE + MISMATCH；
 *  - 与 workId 及 view 的 scenarioId/planId/planVersion 逐键比对，缺键或不一致（含视图缺键
 *    不可核，不猜）→ INDETERMINATE + MISMATCH；
 *  - roles 必须恰覆盖计划角色且无未知/重复 roleId；verdict 仅 CONTRIBUTED/UNPLANNED 可过，
 *    其余（含 BLOCKED/未知值）→ BLOCKED，code 取该行固定码（缺省 MISMATCH）；
 *  - 未计划不掩盖缺供：任一计划角色行缺失或被拒即整体不通过。
 *  返回 { verdict, code, blockedRoles, reasons, roles }：PASS 时 code 为 null。 */
export function judgeFormationContributionEvidence(response, { workId, view, plannedRoles = PLANNED_FEED_ROLES } = {}) {
  const planned = Array.isArray(plannedRoles) && plannedRoles.length > 0 ? plannedRoles : PLANNED_FEED_ROLES;
  const usable = response !== null && typeof response === 'object'
    && Number.isInteger(response.status) && response.status >= 200 && response.status < 300
    && response.json !== null && typeof response.json === 'object' && !Array.isArray(response.json);
  if (!usable) {
    return evidenceGate('INDETERMINATE', CONTRIBUTION_EVIDENCE_UNAVAILABLE, planned, ['供稿证据端点不可用或响应非法']);
  }
  const body = response.json;
  if (body.ok !== true) {
    // 封闭枚举：响应码/角色不在已知集合内的不原样透出，统一折入固定安全码。
    const code = nonEmptyText(body.code) ? evidenceCodeOf(body.code) : CONTRIBUTION_EVIDENCE_UNAVAILABLE;
    const blocked = Array.isArray(body.roles)
      ? body.roles
        .filter((row) => row && typeof row === 'object' && row.verdict === 'BLOCKED'
          && nonEmptyText(row.roleId) && planned.includes(row.roleId))
        .map((row) => row.roleId)
      : [];
    return evidenceGate('BLOCKED', code, blocked.length > 0 ? blocked : planned, ['权威供稿证据判定未通过']);
  }
  if (body.code !== EVIDENCE_OK_CODE) {
    return evidenceGate('INDETERMINATE', CONTRIBUTION_EVIDENCE_MISMATCH, planned, ['ok 为真但整体码非 CONTRIBUTION_EVIDENCE_OK']);
  }
  const mismatchKeys = [];
  if (!nonEmptyText(workId) || body.workId !== workId) mismatchKeys.push('workId');
  for (const key of EVIDENCE_KEY_MATCH_FIELDS) {
    if (view === null || typeof view !== 'object' || view[key] === undefined || body[key] !== view[key]) {
      mismatchKeys.push(key);
    }
  }
  if (mismatchKeys.length > 0) {
    return evidenceGate('INDETERMINATE', CONTRIBUTION_EVIDENCE_MISMATCH, planned,
      [`供稿证据与本轮工作/队形标识不一致或不可核：${mismatchKeys.join('、')}`]);
  }
  const rows = Array.isArray(body.roles) ? body.roles : null;
  if (rows === null) {
    return evidenceGate('INDETERMINATE', CONTRIBUTION_EVIDENCE_MISMATCH, planned, ['roles 缺数组']);
  }
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || !nonEmptyText(row.roleId)) {
      return evidenceGate('INDETERMINATE', CONTRIBUTION_EVIDENCE_MISMATCH, planned, ['判定行缺合法 roleId']);
    }
    if (seen.has(row.roleId)) {
      return evidenceGate('INDETERMINATE', CONTRIBUTION_EVIDENCE_MISMATCH, planned, ['存在重复判定角色行']);
    }
    seen.add(row.roleId);
  }
  for (const role of planned) {
    if (!seen.has(role)) {
      return evidenceGate('INDETERMINATE', CONTRIBUTION_EVIDENCE_MISMATCH, planned, [`缺计划角色判定行：${role}`]);
    }
  }
  for (const row of rows) {
    if (!planned.includes(row.roleId)) {
      return evidenceGate('INDETERMINATE', CONTRIBUTION_EVIDENCE_MISMATCH, planned, ['存在计划外判定角色行']);
    }
  }
  const passVerdicts = new Set(EVIDENCE_PASS_VERDICTS);
  const roles = [];
  const blockedRoles = [];
  const reasons = [];
  let firstBlockCode = null;
  for (const role of planned) {
    const row = rows.find((item) => item.roleId === role);
    if (passVerdicts.has(row.verdict)) {
      roles.push(Object.freeze({ roleId: role, verdict: row.verdict, code: nonEmptyText(row.code) ? evidenceCodeOf(row.code) : null }));
      continue;
    }
    blockedRoles.push(role);
    reasons.push(`${role} 判定不可放行（服务端拒绝，固定码见 code）`);
    if (firstBlockCode === null) firstBlockCode = evidenceCodeOf(row.code);
  }
  if (blockedRoles.length > 0) {
    return evidenceGate('BLOCKED', firstBlockCode ?? CONTRIBUTION_EVIDENCE_MISMATCH, blockedRoles, reasons, roles);
  }
  return evidenceGate('PASS', null, [], [], roles);
}
