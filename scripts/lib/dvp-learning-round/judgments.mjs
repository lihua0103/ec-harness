/** 结构化角色判断解析：只认三种 claim 标记 [ENDORSE]/[CONCERN]/[OBJECT]；
 *  角色级 verdict 只作总体记录，逐条 claim 的标记决定分类与是否进入激活。 */

export const CLAIM_MARKERS = ['ENDORSE', 'CONCERN', 'OBJECT'];
const CLAIM_PATTERN = /^\[(ENDORSE|CONCERN|OBJECT)\]\s+([^\s@]+)@(\d+)(?:\s+([\s\S]*))?$/;

/** 解析一条 claim 文本的标记、knowledgeId、revision 与理由；不匹配返回 null。 */
export function parseClaimMarker(claimText) {
  if (typeof claimText !== 'string') return null;
  const match = CLAIM_PATTERN.exec(claimText.trim());
  if (!match) return null;
  const revision = Number(match[3]);
  if (!Number.isSafeInteger(revision) || revision < 1) return null;
  return {
    marker: match[1],
    knowledgeId: match[2],
    revision,
    reason: (match[4] ?? '').trim(),
    claim: claimText.trim(),
  };
}

function claimTextOf(entry) {
  if (typeof entry === 'string') return entry;
  return entry && typeof entry === 'object' && typeof entry.claim === 'string' ? entry.claim : null;
}

function pushUnique(list, seen, item) {
  const key = `${item.knowledgeId}@${item.revision}`;
  if (seen.has(key)) return;
  seen.add(key);
  list.push(item);
}

/** 判定采集失败的诊断消息：明确要求最终回复包含 clinical-role-judgment/1 JSON 块，写文件不能替代。 */
export function judgmentFailureDetail(code, context = {}) {
  switch (code) {
    case 'JUDGMENT_MISSING':
      return '最终回复缺少 clinical-role-judgment/1 JSON 块（写文件不算）：评审 Run 未产出可解析的结构化角色判断；必须把 ```json 围栏块放在最终回复正文，写 review-verdict.json 不能替代';
    case 'JUDGMENT_INVALID':
      return '最终回复缺少合法的 clinical-role-judgment/1 JSON 块（写文件不算）：需包含 protocol="clinical-role-judgment/1" 且 roles 为数组';
    case 'REVIEWER_ROLE_MISSING':
      return '最终回复缺少 clinical-role-judgment/1 JSON 块（写文件不算）中的 clinical.qc 角色条目：roles 必须包含 id="clinical.qc"（裸 id，不带版本后缀）';
    case 'REVIEW_RUN_MISSING':
      return context.reviewStep
        ? `评审步骤 ${context.reviewStep.stepId}（roleId=${context.reviewStep.roleId ?? '-'}，state=${context.reviewStep.state ?? '-'}）没有 runId，无法读取最终回复中的 clinical-role-judgment/1 JSON 块`
        : '队形视图中未找到评审步骤（stepId=review 或 roleId=clinical.qc），无法读取最终回复中的 clinical-role-judgment/1 JSON 块';
    case 'JUDGMENT_REQUEST_FAILED':
      return '读取 /runs/<runId>/clinical-judgments 失败，无法获取最终回复提取的 clinical-role-judgment/1 JSON 块';
    default:
      return null;
  }
}

/** 解析角色判断文档并分类：无论角色 verdict 是 endorse 还是 concern，
 *  [ENDORSE] 收入 endorse，[CONCERN] 收入 concern，[OBJECT] 收入 object。 */
export function classifyJudgments(document, { reviewerRoleId = 'clinical.qc' } = {}) {
  const empty = {
    valid: false,
    reviewerFound: false,
    endorse: [],
    concern: [],
    object: [],
    blocked: [],
  };
  if (!document || typeof document !== 'object' || Array.isArray(document)
    || document.protocol !== 'clinical-role-judgment/1' || !Array.isArray(document.roles)) {
    return empty;
  }
  const roleEntries = document.roles.filter((role) => role && typeof role === 'object' && role.id === reviewerRoleId);
  if (roleEntries.length === 0) return { ...empty, valid: true, reviewerFound: false };
  const result = { valid: true, reviewerFound: true, endorse: [], concern: [], object: [], blocked: [] };
  const seen = { endorse: new Set(), concern: new Set(), object: new Set(), blocked: new Set() };
  for (const role of roleEntries) {
    const verdict = role.verdict;
    if (verdict !== 'endorse' && verdict !== 'concern' && verdict !== 'object') continue;
    const claims = Array.isArray(role.claims) ? role.claims : [];
    for (const rawClaim of claims) {
      const text = claimTextOf(rawClaim);
      const parsed = parseClaimMarker(text);
      if (parsed === null) continue;
      const item = { ...parsed, verdict, roleId: role.id, roleVersion: role.version ?? null };
      if (parsed.marker === 'ENDORSE') pushUnique(result.endorse, seen.endorse, item);
      else if (parsed.marker === 'CONCERN') pushUnique(result.concern, seen.concern, item);
      else if (parsed.marker === 'OBJECT') pushUnique(result.object, seen.object, item);
      else pushUnique(result.blocked, seen.blocked, item);
    }
  }
  return result;
}
