/** KT-3：dm-dvp 侧规则 IR 对账链（reconciliation matrix）。
 *
 *  职责：把"本次 Run 里每条规则用了哪版知识、落在哪个产物哪一格"整理成封闭、去重、
 *  稳定排序的规范化矩阵，并给出可复算的 matrixDigest（sha256）。
 *  本模块只整理与校验引用事实，不产生任何"验证通过"结论：
 *  - validated 恒为 false（见 refFacts 注释）——它只能由验证回执/独立评分产生。
 *  - 留证不是门禁：上报通道缺席或失败不改变矩阵结果（上报在 index.ts dm_dvp_reconcile）。
 *  不引入任何输入形态标注；合同就是封闭键 + hex64 + 稳定排序。
 */
import { createHash } from 'node:crypto';
import { DvpError } from './parse.js';

/** 规则级对账引用的知识目标：id + 修订 + 内容摘要（与平台 recordRunRuleUsage 的引用形状一致）。 */
export interface KnowledgeRefTuple {
  knowledgeId: string;
  revision: number;
  contentDigest: string;
}
/** 证据引用：slot 标识证据位置（如输入工件内的锚点），contentDigest 是该证据内容的摘要。 */
export interface EvidenceRefTuple {
  slot: string;
  contentDigest: string;
}
/** 产物 locator：产物内容摘要 + 页 + 行键（与平台账的 artifactRef 一致）。 */
export interface ArtifactRefTuple {
  sha256: string;
  page: string;
  rowKey: string;
}
/** 一条规则的对账声明（调用方提交的形状；artifactRef 缺省即 null）。 */
export interface RuleReconciliationClaim {
  ruleId: string;
  knowledgeRefs: KnowledgeRefTuple[];
  evidenceRefs: EvidenceRefTuple[];
  artifactRef: ArtifactRefTuple | null;
}
/** 每条引用的事实标签（FR-011 采用账四标签）。
 *  considered：快照命中且被判定记录（对账链规则声明）显式引用——P1-P0 补齐的中间标签；
 *  used：引用的 revision+contentDigest 与快照逐字节命中（用的确是绑定那版）；
 *  validated 永远只能由验证回执/独立评分产生，工具绝不代盖。 */
export interface KnowledgeRefFacts {
  retrieved: boolean;
  considered: boolean;
  used: boolean;
  validated: boolean;
}
/** 带事实标签的引用。 */
export type ReconciledKnowledgeRef = KnowledgeRefTuple & KnowledgeRefFacts;
/** 一条规则的对账结果：声明 + 事实标签 + 规则级 annotation（撤回/更版提示）。 */
export interface RuleReconciliationResult {
  ruleId: string;
  knowledgeRefs: ReconciledKnowledgeRef[];
  evidenceRefs: EvidenceRefTuple[];
  artifactRef: ArtifactRefTuple | null;
  annotation: string | null;
}
/** 矩阵级缺口：规则零知识引用 / 零证据 / 零产物时逐条列出。 */
export interface ReconciliationGap {
  ruleId: string;
  code: 'MISSING_KNOWLEDGE' | 'MISSING_EVIDENCE' | 'MISSING_ARTIFACT';
}
/** 规范化对账矩阵：digest 只由规范化后的 rules 决定（确定性、可复算、与输入顺序无关）。 */
export interface ReconciliationMatrix {
  runId: string;
  matrixDigest: string;
  rules: RuleReconciliationResult[];
  gaps: ReconciliationGap[];
}
/** 快照条目：dm_dvp_reconcile 从 searchPinnedForRun 的 items 里只取这三个字段。 */
export interface SnapshotEntry {
  knowledgeId: string;
  revision: number;
  contentDigest: string;
}
export interface ReconciliationInput {
  runId: string;
  snapshot: ReadonlyArray<SnapshotEntry>;
  claims: unknown;
}

const HEX64 = /^[a-f0-9]{64}$/;
/** 与平台两侧下游校验一致的标识字符集（platform-knowledge identifier / platform-control RULE_USAGE_ID 的公共交集）。 */
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const RULE_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const MAX_RULES = 512;
const MAX_REFS_PER_RULE = 64;

const invalid = (detail: string): DvpError => new DvpError('RECONCILE_INPUT_INVALID', detail);

/** 封闭键检查：声明形状是合同，未知键一律拒绝（不给静默忽略留口子）。 */
function closedKeys(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value as Record<string, unknown>).every((key) => allowed.includes(key));
}
function hasKeys(value: Record<string, unknown>, required: readonly string[]): boolean {
  return required.every((key) => key in value);
}
function isHex64(value: unknown): value is string {
  return typeof value === 'string' && HEX64.test(value);
}
function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

const CLAIM_KEYS = ['ruleId', 'knowledgeRefs', 'evidenceRefs', 'artifactRef'] as const;
const KNOWLEDGE_REF_KEYS = ['knowledgeId', 'revision', 'contentDigest'] as const;
const EVIDENCE_REF_KEYS = ['slot', 'contentDigest'] as const;
const ARTIFACT_KEYS = ['sha256', 'page', 'rowKey'] as const;
const INPUT_KEYS = ['runId', 'snapshot', 'claims'] as const;
const CLAIMS_KEYS = ['rules'] as const;

/** 结构校验一条知识引用（不做快照比对——那在 normalize 阶段统一做，保证错误顺序确定）。 */
function parseKnowledgeRef(value: unknown): KnowledgeRefTuple {
  if (!closedKeys(value, KNOWLEDGE_REF_KEYS) || !hasKeys(value, KNOWLEDGE_REF_KEYS)) {
    throw invalid('knowledgeRef 只接受 {knowledgeId, revision, contentDigest}');
  }
  const ref = value as Record<string, unknown>;
  if (typeof ref.knowledgeId !== 'string' || !IDENTIFIER.test(ref.knowledgeId)) {
    throw invalid(`knowledgeId 形状非法：${String(ref.knowledgeId)}`);
  }
  if (!isRevision(ref.revision)) throw invalid(`revision 必须是 ≥1 的安全整数：${String(ref.revision)}`);
  if (!isHex64(ref.contentDigest)) throw invalid('contentDigest 必须是 64 位小写十六进制');
  return { knowledgeId: ref.knowledgeId as string, revision: ref.revision as number, contentDigest: ref.contentDigest as string };
}

function parseEvidenceRef(value: unknown): EvidenceRefTuple {
  if (!closedKeys(value, EVIDENCE_REF_KEYS) || !hasKeys(value, EVIDENCE_REF_KEYS)) {
    throw invalid('evidenceRef 只接受 {slot, contentDigest}');
  }
  const ref = value as Record<string, unknown>;
  if (typeof ref.slot !== 'string' || !ref.slot.trim()) throw invalid('slot 必填且非空');
  if (!isHex64(ref.contentDigest)) throw invalid('evidence contentDigest 必须是 64 位小写十六进制');
  return { slot: ref.slot as string, contentDigest: ref.contentDigest as string };
}

function parseArtifactRef(value: unknown): ArtifactRefTuple | null {
  if (value === undefined || value === null) return null;
  if (!closedKeys(value, ARTIFACT_KEYS) || !hasKeys(value, ARTIFACT_KEYS)) {
    throw invalid('artifactRef 只接受 {sha256, page, rowKey}');
  }
  const artifact = value as Record<string, unknown>;
  if (!isHex64(artifact.sha256)) throw invalid('artifactRef.sha256 必须是 64 位小写十六进制');
  if (typeof artifact.page !== 'string' || !artifact.page) throw invalid('artifactRef.page 必填且非空');
  if (typeof artifact.rowKey !== 'string' || !artifact.rowKey) throw invalid('artifactRef.rowKey 必填且非空');
  return { sha256: artifact.sha256 as string, page: artifact.page as string, rowKey: artifact.rowKey as string };
}

function parseClaim(value: unknown): RuleReconciliationClaim {
  if (!closedKeys(value, CLAIM_KEYS) || !hasKeys(value, ['ruleId', 'knowledgeRefs', 'evidenceRefs'])) {
    throw invalid('claim 只接受 {ruleId, knowledgeRefs, evidenceRefs, artifactRef?}');
  }
  const claim = value as Record<string, unknown>;
  if (typeof claim.ruleId !== 'string' || !RULE_ID.test(claim.ruleId)) throw invalid(`ruleId 形状非法：${String(claim.ruleId)}`);
  if (!Array.isArray(claim.knowledgeRefs) || claim.knowledgeRefs.length > MAX_REFS_PER_RULE) {
    throw invalid(`knowledgeRefs 必须是数组且 ≤ ${MAX_REFS_PER_RULE} 条`);
  }
  if (!Array.isArray(claim.evidenceRefs) || claim.evidenceRefs.length > MAX_REFS_PER_RULE) {
    throw invalid(`evidenceRefs 必须是数组且 ≤ ${MAX_REFS_PER_RULE} 条`);
  }
  return {
    ruleId: claim.ruleId as string,
    knowledgeRefs: claim.knowledgeRefs.map(parseKnowledgeRef),
    evidenceRefs: claim.evidenceRefs.map(parseEvidenceRef),
    artifactRef: parseArtifactRef(claim.artifactRef),
  };
}

/** 声明数组规范化：结构校验 → 去重（完全相同的重复声明/引用折叠为一条；同键不同值的冲突拒绝）→ 稳定排序。 */
function normalizeClaims(claims: unknown): RuleReconciliationClaim[] {
  if (!closedKeys(claims, CLAIMS_KEYS) || !hasKeys(claims as Record<string, unknown>, CLAIMS_KEYS)) {
    throw invalid('claims 只接受 {rules:[...]}');
  }
  const rules = (claims as { rules: unknown }).rules;
  if (!Array.isArray(rules)) throw invalid('claims.rules 必须是数组');
  if (rules.length === 0 || rules.length > MAX_RULES) throw invalid(`claims.rules 需为 1..${MAX_RULES} 条`);
  const byRuleId = new Map<string, RuleReconciliationClaim>();
  for (const raw of rules) {
    const claim = parseClaim(raw);
    rejectRefConflicts(
      claim.knowledgeRefs.map((ref) => [`${ref.knowledgeId}@${ref.revision}`, ref.contentDigest] as const),
      `规则 ${claim.ruleId} 的知识引用冲突：同一 (knowledgeId, revision) 携带不同 contentDigest`,
    );
    rejectRefConflicts(
      claim.evidenceRefs.map((ref) => [ref.slot, ref.contentDigest] as const),
      `规则 ${claim.ruleId} 的证据引用冲突：同一 slot 携带不同 contentDigest`,
    );
    const knowledgeRefs = dedupeSorted(
      claim.knowledgeRefs.map((ref) => JSON.stringify([ref.knowledgeId, ref.revision, ref.contentDigest])),
    ).map((key) => {
      const [knowledgeId, revision, contentDigest] = JSON.parse(key) as [string, number, string];
      return { knowledgeId, revision, contentDigest };
    });
    const evidenceRefs = dedupeSorted(
      claim.evidenceRefs.map((ref) => JSON.stringify([ref.slot, ref.contentDigest])),
    ).map((key) => {
      const [slot, contentDigest] = JSON.parse(key) as [string, string];
      return { slot, contentDigest };
    });
    const normalized: RuleReconciliationClaim = {
      ruleId: claim.ruleId,
      knowledgeRefs,
      evidenceRefs,
      artifactRef: claim.artifactRef,
    };
    const key = JSON.stringify(normalized);
    const existing = byRuleId.get(claim.ruleId);
    if (existing) {
      if (JSON.stringify(existing) !== key) throw invalid(`ruleId 重复且内容冲突：${claim.ruleId}`);
      continue; // 完全相同的重复声明幂等折叠。
    }
    byRuleId.set(claim.ruleId, normalized);
  }
  return [...byRuleId.values()].sort((a, b) => (a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0));
}

/** 同键不同值的冲突先于去重拒绝（完全相同的重复才允许幂等折叠）；键集排序保证稳定输出。 */
function rejectRefConflicts(pairs: ReadonlyArray<readonly [string, string]>, detail: string): void {
  const seen = new Map<string, string>();
  for (const [key, value] of pairs) {
    const previous = seen.get(key);
    if (previous !== undefined && previous !== value) throw invalid(detail);
    seen.set(key, value);
  }
}

/** 排序 + 去重：完全相同的键折叠为一条，排序保证矩阵与输入顺序无关。 */
function dedupeSorted(keys: string[]): string[] {
  return [...new Set(keys)].sort();
}

/** 每条引用的事实标签。
 *  retrieved：该 (knowledgeId, revision) 在本次 Run 的固定快照中出现（检索层确实取到过）。
 *  used：本规则显式引用该条，且 revision + contentDigest 与快照命中（引用的不是"同名的另一版"）。
 *  validated：恒为 false。验证结论只能由验证回执（platform-knowledge receipts）或独立评分产生；
 *  模型自评、工具执行成功、知识状态 ACTIVE 都不等于 validated——本工具绝不代盖"已验证"章。 */
function refFacts(ref: KnowledgeRefTuple, snapshotIndex: Map<string, string>): ReconciledKnowledgeRef {
  const snapshotDigest = snapshotIndex.get(`${ref.knowledgeId}@${ref.revision}`);
  const retrieved = snapshotDigest !== undefined;
  // FR-011 considered：本引用出现在判定记录（规则声明）且快照命中 → 纳入判定考量；
  // 未命中快照的引用不构成 considered（"命中"前提不成立），used 也不成立。
  const considered = retrieved;
  const used = considered && snapshotDigest === ref.contentDigest;
  return { knowledgeId: ref.knowledgeId, revision: ref.revision, contentDigest: ref.contentDigest, retrieved, considered, used, validated: false };
}

/** 构建规范化对账矩阵。
 *  - 未知键 / 形状不符 / 摘要非 hex64 → RECONCILE_INPUT_INVALID。
 *  - knowledgeId 完全不在快照 → KNOWLEDGE_REF_NOT_IN_SNAPSHOT（整体拒绝：引用越快照是合同违反）。
 *  - 同 (knowledgeId, revision) 摘要不符 → KNOWLEDGE_REF_DIGEST_MISMATCH（整体拒绝：引用漂移）。
 *  - id 在快照但被引 revision 不在 → 不拒绝：该规则结果带 annotation（可能已撤回/更版），事实标签如实标注。
 *  - matrixDigest 只由规范化后的 rules（去重 + 稳定排序）决定，sha256 可复算；runId/快照不参与摘要，
 *    因为平台账每行都单独携带 run_id，矩阵内容相同的重复上报应得到同一摘要（幂等可对账）。 */
export function buildReconciliationMatrix(input: unknown): ReconciliationMatrix {
  if (!closedKeys(input, INPUT_KEYS) || !hasKeys(input as Record<string, unknown>, INPUT_KEYS)) {
    throw invalid('input 只接受 {runId, snapshot, claims}');
  }
  const payload = input as Record<string, unknown>;
  if (typeof payload.runId !== 'string' || !payload.runId) throw invalid('runId 必填');
  if (!Array.isArray(payload.snapshot)) throw invalid('snapshot 必须是数组');
  const snapshotIndex = new Map<string, string>();
  for (const entry of payload.snapshot as unknown[]) {
    if (!entry || typeof entry !== 'object') throw invalid('snapshot 条目必须是对象');
    const record = entry as Record<string, unknown>;
    if (typeof record.knowledgeId !== 'string' || !isRevision(record.revision) || !isHex64(record.contentDigest)) {
      throw invalid('snapshot 条目必须含 {knowledgeId, revision, contentDigest}');
    }
    snapshotIndex.set(`${record.knowledgeId}@${record.revision}`, record.contentDigest as string);
  }
  const snapshotIds = new Set([...snapshotIndex.keys()].map((key) => key.split('@', 2)[0]));
  const rules = normalizeClaims(payload.claims);
  const results: RuleReconciliationResult[] = [];
  const gaps: ReconciliationGap[] = [];
  for (const rule of rules) {
    const annotations: string[] = [];
    for (const ref of rule.knowledgeRefs) {
      if (!snapshotIds.has(ref.knowledgeId)) {
        throw new DvpError('KNOWLEDGE_REF_NOT_IN_SNAPSHOT', `${ref.knowledgeId} 不在 Run ${payload.runId} 的固定知识快照内：越快照引用是合同违反，请核对 runId 或先在 Run 内检索。`);
      }
      const hasRevision = snapshotIndex.has(`${ref.knowledgeId}@${ref.revision}`);
      if (!hasRevision) {
        // id 在快照、被引修订不在：不整体拒绝——如实标注（可能已撤回/更版），事实标签照常落。
        annotations.push(`${ref.knowledgeId}@${ref.revision} 不在快照修订集合内，可能已撤回或更版`);
        continue;
      }
      const snapshotDigest = snapshotIndex.get(`${ref.knowledgeId}@${ref.revision}`);
      if (snapshotDigest !== ref.contentDigest) {
        throw new DvpError('KNOWLEDGE_REF_DIGEST_MISMATCH', `${ref.knowledgeId}@${ref.revision} 的 contentDigest 与快照不符：引用漂移（快照 ${snapshotDigest}，声明 ${ref.contentDigest}）。`);
      }
    }
    const reconciled: RuleReconciliationResult = {
      ruleId: rule.ruleId,
      knowledgeRefs: rule.knowledgeRefs.map((ref) => refFacts(ref, snapshotIndex)),
      evidenceRefs: rule.evidenceRefs,
      artifactRef: rule.artifactRef,
      annotation: annotations.length ? annotations.join('；') : null,
    };
    results.push(reconciled);
    if (rule.knowledgeRefs.length === 0) gaps.push({ ruleId: rule.ruleId, code: 'MISSING_KNOWLEDGE' });
    if (rule.evidenceRefs.length === 0) gaps.push({ ruleId: rule.ruleId, code: 'MISSING_EVIDENCE' });
    if (rule.artifactRef === null) gaps.push({ ruleId: rule.ruleId, code: 'MISSING_ARTIFACT' });
  }
  // 规范化矩阵串：键序固定（构造顺序）+ 数组已排序，JSON.stringify 即 canonical；摘要对它做 sha256。
  const canonicalRules = results.map((rule) => ({
    ruleId: rule.ruleId,
    knowledgeRefs: rule.knowledgeRefs.map((ref) => ({
      knowledgeId: ref.knowledgeId,
      revision: ref.revision,
      contentDigest: ref.contentDigest,
      retrieved: ref.retrieved,
      considered: ref.considered,
      used: ref.used,
      validated: ref.validated,
    })),
    evidenceRefs: rule.evidenceRefs,
    artifactRef: rule.artifactRef,
    annotation: rule.annotation,
  }));
  const matrixDigest = createHash('sha256').update(JSON.stringify({ rules: canonicalRules })).digest('hex');
  return { runId: payload.runId as string, matrixDigest, rules: results, gaps };
}
