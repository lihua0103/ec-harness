/** EL13S3C1 EL-09/DEC1A 学习侧按 receiptId 的权威反查（仅内部只读，§9 独立小函数）。
 *  - 只读：不写任何表、不开事务；要求调用方已开启事务（复用 requireActiveTransaction）。
 *  - 受信同域上下文（ExplicitDecisionScope 四域非空）+ 选中回执标识（receiptId + run/物/版本/sha）
 *    + 学习侧已知知识三元组；域外事实不泄露（INVALID/UNAVAILABLE 只给固定原因码，不带跨域值）。
 *  - 先按 receiptId+四域严格反查 explicit_decision_receipt_links，再核真实终稿回执
 *    （delivery_final_receipts 同连接同域：ACTIVE、同物、同 run、同 sha、payload 域一致）。
 *  - 查无关联仅在「严格查无且回执真实同域」时成立（NO_ASSOCIATION）；无关联不证明终稿通过或生效。
 *  - 有关联必须经 getExplicitDecisionReceiptLink 动态复核（决策撤回/回执失效/时序坏 → undefined，
 *    判 INVALID），并比对同一键（run/物/版本/sha）与原版知识三元组（decision.knowledgeRef）。
 *  - 域错、歧义、原件不符、坏行、异常一律不退 NO_ASSOCIATION：可判定给 INVALID（固定原因码），
 *    不可判定给 UNAVAILABLE；坏行/绑定不一致等受控存储异常转 UNAVAILABLE，其余原样上抛不吞错。
 *  - 本模块不替代知识审核：VALID 只代表「该回执与该决策原件精确绑定且当前动态有效」。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import {
  checkedScope,
  DECISION_COLUMN_LIST,
  decodeDecisionRow,
  exactKeys,
  EXPLICIT_DECISION_CONFLICT,
  EXPLICIT_DECISION_INVALID,
  EXPLICIT_DECISION_ROW_INVALID,
  invalid,
  isCanonicalIso,
  isPlainRecord,
  LINK_COLUMN_LIST,
  nonEmptyText,
  positiveInteger,
  rowInvalid,
  sha256Hex,
  type ExplicitDecisionScope,
} from '../delivery/explicit-decision-codec.js';
import {
  getExplicitDecisionReceiptLink,
  requireActiveTransaction,
  type ExplicitDecisionReceiptLink,
} from '../delivery/explicit-decision-receipt-link.js';

export interface LearningReceiptAuthorityInput {
  receiptId: string;
  runId: string;
  artifactId: string;
  version: string;
  revision: number;
  sha256: string;
  knowledge: { entryId: string; revision: number; contentDigest: string };
}

export interface LearningReceiptAuthorityKnowledge {
  entryId: string;
  revision: number;
  contentDigest: string;
}

/** 无/有效/失效/不可用四态：NO_ASSOCIATION 仅严格查无且回执真实同域成立。 */
export type LearningReceiptAuthorityVerdict =
  | { readonly kind: 'NO_ASSOCIATION' }
  | { readonly kind: 'VALID'; readonly link: ExplicitDecisionReceiptLink; readonly knowledge: LearningReceiptAuthorityKnowledge }
  | { readonly kind: 'INVALID'; readonly reason: string }
  | { readonly kind: 'UNAVAILABLE'; readonly reason: string };

const AUTHORITY_INPUT_REQUIRED = [
  'receiptId', 'runId', 'artifactId', 'version', 'revision', 'sha256', 'knowledge',
] as const;
const KNOWLEDGE_KEYS = ['entryId', 'revision', 'contentDigest'] as const;

/** 与 explicit-decision-receipt-link.ts 同列同条件（字节一致，供同连接桩/PG 同计划执行）。 */
const SELECT_FINAL_RECEIPT_SQL = 'SELECT receipt_id, tenant_id, project_id, artifact_id, revision, state, producer_run_id, artifact_sha256, created_at, payload FROM delivery_final_receipts WHERE receipt_id=? AND tenant_id=? AND project_id=?';
const SELECT_LINKS_BY_RECEIPT_SQL = `SELECT ${LINK_COLUMN_LIST.join(', ')} FROM explicit_decision_receipt_links WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND receipt_id=?`;
const SELECT_DECISION_SQL = `SELECT ${DECISION_COLUMN_LIST.join(', ')} FROM explicit_decisions WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND evidence_id=?`;

const firstRow = (db: PgConnection, sql: string, params: unknown[]): Record<string, unknown> | undefined => {
  const row = db.prepare(sql).get(...params);
  if (row === undefined || row === null) return undefined;
  if (typeof row !== 'object' || Array.isArray(row)) throw rowInvalid('查询返回行不是对象');
  return row as Record<string, unknown>;
};

const textOf = (value: unknown, field: string): string => {
  if (typeof value !== 'string') throw rowInvalid(`列 ${field} 类型非法`);
  return value;
};

const intOf = (value: unknown, field: string): number => {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  throw rowInvalid(`列 ${field} 类型非法`);
};

/** 回执流水号（BIGINT 回读可能为字符串）：正整数才合法。 */
const receiptRevisionOf = (value: unknown): number | undefined => {
  if (typeof value === 'number' && positiveInteger(value)) return value;
  if (typeof value === 'string' && /^[1-9][0-9]*$/.test(value)) {
    const revision = Number(value);
    if (positiveInteger(revision)) return revision;
  }
  return undefined;
};

const payloadRecordOf = (raw: unknown): Record<string, unknown> | undefined => {
  if (typeof raw !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

interface ParsedAuthorityInput {
  receiptId: string;
  runId: string;
  artifactId: string;
  version: string;
  revision: number;
  sha256: string;
  knowledge: LearningReceiptAuthorityKnowledge;
}

/** 封闭解析学习侧反查输入：未知键/缺键/空文本/非法摘要一律 EXPLICIT_DECISION_INVALID（调用方契约错）。 */
const parseAuthorityInput = (input: unknown): ParsedAuthorityInput => {
  if (!isPlainRecord(input)) throw invalid('input');
  if (!exactKeys(input, AUTHORITY_INPUT_REQUIRED)) throw invalid('input.keys');
  const receiptId = input.receiptId;
  if (!nonEmptyText(receiptId)) throw invalid('receiptId');
  const runId = input.runId;
  if (!nonEmptyText(runId)) throw invalid('runId');
  const artifactId = input.artifactId;
  if (!nonEmptyText(artifactId)) throw invalid('artifactId');
  const version = input.version;
  if (!nonEmptyText(version)) throw invalid('version');
  const revision = input.revision;
  if (!positiveInteger(revision)) throw invalid('revision');
  const shaRaw = input.sha256;
  if (!sha256Hex(shaRaw)) throw invalid('sha256');
  const knowledgeRaw = input.knowledge;
  if (!isPlainRecord(knowledgeRaw)) throw invalid('knowledge');
  if (!exactKeys(knowledgeRaw, KNOWLEDGE_KEYS)) throw invalid('knowledge.keys');
  const entryId = knowledgeRaw.entryId;
  if (!nonEmptyText(entryId)) throw invalid('knowledge.entryId');
  const knowledgeRevision = knowledgeRaw.revision;
  if (!positiveInteger(knowledgeRevision)) throw invalid('knowledge.revision');
  const contentDigest = knowledgeRaw.contentDigest;
  if (!sha256Hex(contentDigest)) throw invalid('knowledge.contentDigest');
  return {
    receiptId, runId, artifactId, version, revision, sha256: String(shaRaw).toLowerCase(),
    knowledge: { entryId, revision: knowledgeRevision, contentDigest: String(contentDigest).toLowerCase() },
  };
};

/** 只读核真实终稿回执（verifyRealReceipt 同口径去 boundAt 等式）：真实 ACTIVE 同域（tenant/project/
 *  run/物/sha + payload scope/identity 域一致 = 权限来源域）返回 undefined；可判定不符返回固定原因码。
 *  不读域外行：跨域 receipt 在本域查无 → receipt.missing，不泄露域外存在性。 */
const verifySelectedReceipt = (
  scope: ExplicitDecisionScope,
  parsed: ParsedAuthorityInput,
  db: PgConnection,
): string | undefined => {
  const row = firstRow(db, SELECT_FINAL_RECEIPT_SQL, [parsed.receiptId, scope.tenantId, scope.projectId]);
  if (row === undefined) return 'receipt.missing';
  if (row.receipt_id !== parsed.receiptId || row.tenant_id !== scope.tenantId || row.project_id !== scope.projectId) {
    return 'receipt.identity';
  }
  if (row.state !== 'ACTIVE') return 'receipt.state';
  if (row.artifact_id !== parsed.artifactId) return 'receipt.artifact';
  if (String(row.producer_run_id) !== parsed.runId) return 'receipt.run';
  if (String(row.artifact_sha256).toLowerCase() !== parsed.sha256) return 'receipt.sha';
  const payload = payloadRecordOf(row.payload);
  if (payload === undefined) return 'receipt.payload';
  const artifact = payload.artifact;
  const scopeObj = payload.scope;
  const identity = payload.identity;
  if (!isPlainRecord(artifact) || !isPlainRecord(scopeObj) || !isPlainRecord(identity)) return 'receipt.payload.shape';
  if (payload.receiptId !== parsed.receiptId || payload.receiptType !== 'final' || payload.state !== 'ACTIVE') {
    return 'receipt.payload.identity';
  }
  if (payload.artifactId !== parsed.artifactId || payload.producerRunId !== parsed.runId) return 'receipt.payload.target';
  if (typeof artifact.sha256 !== 'string' || artifact.sha256.toLowerCase() !== parsed.sha256) return 'receipt.payload.sha';
  if (scopeObj.projectId !== scope.projectId || scopeObj.orgId !== scope.orgId || scopeObj.regionId !== scope.regionId) {
    return 'receipt.payload.domain';
  }
  if (identity.tenantId !== scope.tenantId || identity.projectId !== scope.projectId || identity.artifactId !== parsed.artifactId) {
    return 'receipt.payload.scope';
  }
  const receiptRevision = receiptRevisionOf(row.revision);
  if (receiptRevision === undefined) return 'receipt.revision';
  const payloadRevision = payload.revision;
  if (!positiveInteger(payloadRevision)) return 'receipt.payload.revision';
  const identityRevision = identity.revision;
  if (!positiveInteger(identityRevision)) return 'receipt.payload.identity.revision';
  if (payloadRevision !== receiptRevision || identityRevision !== receiptRevision) return 'receipt.revision';
  const issuedAt = row.created_at;
  if (typeof issuedAt !== 'string' || !isCanonicalIso(issuedAt)) return 'receipt.issuedAt';
  if (payload.createdAt !== issuedAt) return 'receipt.payload.createdAt';
  return undefined;
};

/** 按 receiptId+四域严格反查绑定行；行形非对象即坏行（EXPLICIT_DECISION_ROW_INVALID）。 */
const selectLinkRows = (
  db: PgConnection,
  scopeParams: readonly string[],
  receiptId: string,
): Array<Record<string, unknown>> => {
  const rows = db.prepare(SELECT_LINKS_BY_RECEIPT_SQL).all(...scopeParams, receiptId) as unknown;
  if (!Array.isArray(rows)) throw rowInvalid('绑定行查询结果不是数组');
  return rows.map((row) => {
    if (row === undefined || row === null || typeof row !== 'object' || Array.isArray(row)) {
      throw rowInvalid('绑定行不是对象');
    }
    return row as Record<string, unknown>;
  });
};

/** 最小解码绑定行（作用域必须与查询一致；坏列显式拒绝）：只取反查比对所需键。 */
const decodeLinkRowForAuthority = (
  scope: ExplicitDecisionScope,
  row: Record<string, unknown>,
): { evidenceId: string; runId: string; artifactId: string; version: string; revision: number; sha256: string } => {
  if (row.tenant_id !== scope.tenantId || row.project_id !== scope.projectId
    || row.org_id !== scope.orgId || row.region_id !== scope.regionId) {
    throw rowInvalid('绑定行作用域与查询不一致');
  }
  const evidenceId = textOf(row.evidence_id, 'evidence_id');
  if (evidenceId.trim() === '') throw rowInvalid('绑定行关键列为空');
  const sha = textOf(row.artifact_sha256, 'artifact_sha256').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sha)) throw rowInvalid('绑定行 artifact_sha256 非规范摘要');
  const revision = intOf(row.artifact_revision, 'artifact_revision');
  if (!positiveInteger(revision)) throw rowInvalid('绑定行 artifact_revision 非法');
  return {
    evidenceId,
    runId: textOf(row.run_id, 'run_id'),
    artifactId: textOf(row.artifact_id, 'artifact_id'),
    version: textOf(row.artifact_version, 'artifact_version'),
    revision,
    sha256: sha,
  };
};

const linkKeysMatch = (
  link: ReturnType<typeof decodeLinkRowForAuthority>,
  parsed: ParsedAuthorityInput,
): boolean =>
  link.runId === parsed.runId && link.artifactId === parsed.artifactId
  && link.version === parsed.version && link.revision === parsed.revision
  && link.sha256 === parsed.sha256;

/** 读决策原件并比对原版知识三元组：一致返回原件三元组；不一致返回 undefined（INVALID）。 */
const knowledgeTripleOf = (
  db: PgConnection,
  scope: ExplicitDecisionScope,
  scopeParams: readonly string[],
  evidenceId: string,
  parsed: ParsedAuthorityInput,
): LearningReceiptAuthorityKnowledge | undefined => {
  const row = firstRow(db, SELECT_DECISION_SQL, [...scopeParams, evidenceId]);
  if (row === undefined) throw rowInvalid('决策原件缺失');
  const decision = decodeDecisionRow(scope, row);
  const ref = decision.knowledgeRef;
  if (ref.entryId !== parsed.knowledge.entryId || ref.revision !== parsed.knowledge.revision
    || ref.contentDigest !== parsed.knowledge.contentDigest) {
    return undefined;
  }
  return { entryId: ref.entryId, revision: ref.revision, contentDigest: ref.contentDigest };
};

const noAssociation: LearningReceiptAuthorityVerdict = { kind: 'NO_ASSOCIATION' };
const fail = (reason: string): LearningReceiptAuthorityVerdict => ({ kind: 'INVALID', reason });
const unavailable = (reason: string): LearningReceiptAuthorityVerdict => ({ kind: 'UNAVAILABLE', reason });

/** 学习侧权威反查：要求调用方活动事务；受控存储异常（坏行/冲突/输入键）转 UNAVAILABLE，
 *  其余异常（含真实存储错误）原样上抛——任何异常路径都不返回 NO_ASSOCIATION。 */
export function lookupLearningReceiptAuthority(
  db: PgConnection,
  scopeInput: unknown,
  input: unknown,
): LearningReceiptAuthorityVerdict {
  requireActiveTransaction(db, 'learningReceiptAuthority');
  // 受信上下文与输入解析在异常边界之外：调用方契约错（域/键/形状）原样上抛，不转任何 verdict。
  const scope = checkedScope(scopeInput);
  const parsed = parseAuthorityInput(input);
  try {
    const scopeParams = [scope.tenantId, scope.projectId, scope.orgId, scope.regionId];
    const links = selectLinkRows(db, scopeParams, parsed.receiptId);
    // receipt_id 全局唯一（explicit_decision_receipt_links_receipt_uq）；同域多行即不可判定。
    if (links.length > 1) return unavailable('link.ambiguous');
    if (links.length === 1) {
      const link = decodeLinkRowForAuthority(scope, links[0]!);
      const receiptFail = verifySelectedReceipt(scope, parsed, db);
      if (receiptFail !== undefined) return fail(receiptFail);
      if (!linkKeysMatch(link, parsed)) return fail('link.target');
      const fresh = getExplicitDecisionReceiptLink(db, scope, link.evidenceId);
      if (fresh === undefined) return fail('link.stale');
      if (fresh.receiptId !== parsed.receiptId || fresh.evidenceId !== link.evidenceId) {
        return unavailable('link.mismatch');
      }
      const knowledge = knowledgeTripleOf(db, scope, scopeParams, link.evidenceId, parsed);
      if (knowledge === undefined) return fail('knowledge.mismatch');
      return { kind: 'VALID', link: fresh, knowledge };
    }
    const receiptFail = verifySelectedReceipt(scope, parsed, db);
    if (receiptFail !== undefined) return fail(receiptFail);
    return noAssociation;
  } catch (error) {
    if (error instanceof PlatformError
      && (error.code === EXPLICIT_DECISION_ROW_INVALID || error.code === EXPLICIT_DECISION_CONFLICT
        || error.code === EXPLICIT_DECISION_INVALID)) {
      return unavailable(`read:${error.code}`);
    }
    throw error;
  }
}
