/** 结构化临床角色输出契约（平台级，目标 §6）：每个被注入 prompt 的临床专家角色必须产出
 *  统一结构的判断文档——判断（verdict+claims）、证据引用（evidence）、冲突（conflicts）、
 *  待确认事项（openQuestions）、建议动作（suggestedActions）。控制面在结果收口按本契约
 *  封闭校验；畸形声明让 Run 失败而不是被静默裁剪（与 E1-4 findings 同一原则）。 */
export interface ClinicalRoleJudgmentClaim {
  claim: string;
  evidence: readonly string[];
  conflicts: readonly string[];
  openQuestions: readonly string[];
  suggestedActions: readonly string[];
}

export interface ClinicalRoleJudgmentEntry {
  id: string;
  version: string;
  verdict: 'endorse' | 'concern' | 'object';
  claims: readonly ClinicalRoleJudgmentClaim[];
}

export interface ClinicalRoleJudgmentDocument {
  protocol: 'clinical-role-judgment/1';
  roles: readonly ClinicalRoleJudgmentEntry[];
}

const JUDGMENT_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const VERDICTS = new Set(['endorse', 'concern', 'object']);
const fail = (field: string): never => {
  throw new Error(`CLINICAL_ROLE_JUDGMENT_INVALID:${field}`);
};

const identifierField = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !JUDGMENT_IDENTIFIER.test(value)) fail(field);
  return value as string;
};
const textField = (value: unknown, field: string, max: number): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(field);
  return value as string;
};
const stringList = (value: unknown, field: string, maxItems: number, maxLen: number): readonly string[] => {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > maxItems) fail(field);
  return Object.freeze((value as unknown[]).map((item) => textField(item, field, maxLen)));
};

/** 启动前封闭校验：未知字段、畸形角色、畸形判断一律 `CLINICAL_ROLE_JUDGMENT_INVALID:*`。
 *  角色 ≤ 16、每角色判断 ≤ 16、引用 ≤ 16 条；文本长度有上限——这是结构化元数据，不是报告正文。 */
export function parseClinicalRoleJudgments(value: unknown): ClinicalRoleJudgmentDocument {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('document');
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'protocol' && key !== 'roles') fail(key);
  }
  if (record.protocol !== 'clinical-role-judgment/1') fail('protocol');
  const rawRoles: unknown = record.roles;
  if (!Array.isArray(rawRoles) || rawRoles.length > 16) fail('roles');
  const roles = Object.freeze((rawRoles as unknown[]).map((entry): ClinicalRoleJudgmentEntry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('role');
    const role = entry as Record<string, unknown>;
    for (const key of Object.keys(role)) {
      if (key !== 'id' && key !== 'version' && key !== 'verdict' && key !== 'claims') fail(`role.${key}`);
    }
    if (role.verdict !== 'endorse' && role.verdict !== 'concern' && role.verdict !== 'object') fail('verdict');
    const rawClaims: unknown = role.claims;
    if (!Array.isArray(rawClaims) || rawClaims.length > 16) fail('claims');
    const claims = Object.freeze((rawClaims as unknown[]).map((raw): ClinicalRoleJudgmentClaim => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('claim');
      const claim = raw as Record<string, unknown>;
      for (const key of Object.keys(claim)) {
        if (key !== 'claim' && key !== 'evidence' && key !== 'conflicts' && key !== 'openQuestions' && key !== 'suggestedActions') {
          fail(`claim.${key}`);
        }
      }
      return Object.freeze({
        claim: textField(claim.claim, 'claim', 2000),
        evidence: stringList(claim.evidence, 'evidence', 16, 160),
        conflicts: stringList(claim.conflicts, 'conflicts', 16, 500),
        openQuestions: stringList(claim.openQuestions, 'openQuestions', 16, 500),
        suggestedActions: stringList(claim.suggestedActions, 'suggestedActions', 16, 500),
      });
    }));
    return Object.freeze({
      id: identifierField(role.id, 'id'),
      version: identifierField(role.version, 'version'),
      verdict: role.verdict as ClinicalRoleJudgmentEntry['verdict'],
      claims,
    });
  }));
  // 同一角色只出现一次：多 provider 的同一角色在注入层已合并为一份角色上下文。
  const seen = new Set<string>();
  for (const role of roles) {
    const key = `${role.id}@${role.version}`;
    if (seen.has(key)) fail(`duplicate role ${key}`);
    seen.add(key);
  }
  return Object.freeze({ protocol: 'clinical-role-judgment/1' as const, roles });
}

/** 目标 §6 收口辅助：从最终回复文本提取角色判断 JSON 块（```json 围栏、含协议标记）。
 *  返回：解析成功的文档（已按契约校验）；未找到块 → undefined（如实缺省，不伪造）；
 *  找到块但解析失败 → 返回原始文本（收口封闭校验将拒绝——宣布了协议却不守约即失败，
 *  绝不静默裁剪）。worker 侧在 platform-result.json 未携带 clinicalRoleJudgments 字段时
 *  用它从 summary 回退提取。 */
export function extractClinicalRoleJudgments(text: string): ClinicalRoleJudgmentDocument | string | undefined {
  if (!text || text.length > 40_000) return undefined;
  // 容忍 LLM 截断：未闭合的 ```json 围栏按「补齐围栏再扫描」处理，截断块同样被提取。
  const normalized = text.trimEnd().endsWith('```') ? text : `${text}\n\`\`\``;
  let last: string | undefined;
  for (const match of normalized.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) {
    if (match[1]?.includes('clinical-role-judgment/1')) last = match[1];
  }
  if (last === undefined) return undefined;
  try {
    return parseClinicalRoleJudgments(JSON.parse(last.trim()));
  } catch {
    return last.trim();
  }
}
