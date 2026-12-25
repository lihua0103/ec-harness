/** DEC1C4A2：撤回目标重放精确性。
 *  反例：retract(A,K) 后 retract(B,K)，A/B 提交键不同、其余内容同——旧实现幂等命中只比项目/岗位/内容指纹，
 *  同指纹误返 duplicate:true，导致 B 被误 ACK 已撤。修复后重放必须核持久原ID绑定（PG 列 retracts_evidence_id /
 *  内存账 retracts 映射，绝不取请求回显），缺失/错配一律 IDEMPOTENCY_KEY_REUSED；首返与重放响应携带
 *  retractsEvidenceId（仅由实写绑定取得），普通提交响应不新增字段、指纹与既有语义不变。
 *  内存账与 PG 存储层均以无库桩覆盖，不连真实 PG。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDecisionEvidenceLedger,
  DECISION_EVIDENCE_SCHEMA_VERSION,
  IDEMPOTENCY_KEY_REUSED,
  type DecisionEvidence,
} from '../src/feedback/decision-evidence-v1.js';
import { retractEvidence, submitEvidence } from '../src/pg/store/decision-evidence.js';

const SCHEMA = DECISION_EVIDENCE_SCHEMA_VERSION;
const DIGEST = 'a'.repeat(64);
const OBSERVED_AT = '2026-01-01T00:00:00.000Z';
const OPTIONS = { trustedRole: 'role-cardiology', trustedProjectId: 'proj-1', now: OBSERVED_AT };
const RETRACT_KEY = 'retract-key-K';
const RETRACT_INPUT = { idempotencyKey: RETRACT_KEY, sourceEventId: 'retract-src-1', observedAt: OBSERVED_AT };

function evidenceInput(evidenceId: string, submitKey: string): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA,
    evidenceId,
    idempotencyKey: submitKey,
    runId: 'run-1',
    projectId: 'proj-1',
    scenarioId: 'scenario-1',
    target: { objectType: 'field', businessObjectId: 'field-1', version: '1.0.0', revision: 1, sha256: DIGEST },
    knowledgeRef: { entryId: 'entry-1', revision: 1, contentDigest: DIGEST, scope: 'shared' },
    decision: 'ADOPTED',
    reasonCode: 'APPLICABLE',
    rationale: 'clinically applicable',
    nextRoundCheck: { plannedRoundId: 'round-1', criterionId: 'crit-1', status: 'PENDING' },
    usageEvents: [{ kind: 'RETRIEVED', eventId: 'evt-1', runId: 'run-1' }],
    observedAt: OBSERVED_AT,
    sourceEventId: 'src-1',
    state: 'ACTIVE',
  };
}

const RESOLVER = () => ({ revision: 1, contentDigest: DIGEST, scope: 'shared' as const });
const REVISION_RESOLVER = () => ({ contentDigest: DIGEST, scope: 'shared' as const });

/** 无库 PG 连接桩：只实现 submitEvidence/retractEvidence 触及的 SQL；未覆盖语句显式失败。 */
const EVIDENCE_COLUMNS = [
  'schema_version', 'evidence_id', 'idempotency_key', 'run_id', 'project_id', 'scenario_id', 'role_id',
  'target_object_type', 'target_business_object_id', 'target_version', 'target_revision', 'target_sha256',
  'target_visit_id', 'target_form_id', 'target_field_name', 'knowledge_entry_id', 'knowledge_revision',
  'knowledge_content_digest', 'knowledge_scope', 'decision', 'reason_code', 'rationale',
  'next_round_planned_round_id', 'next_round_criterion_id', 'next_round_status', 'usage_events',
  'correction_id', 'retracts_evidence_id', 'observed_at', 'source_event_id', 'state', 'org_id', 'region_id',
] as const;

function makeConn() {
  const evidenceRows: Record<string, unknown>[] = [];
  const byEvidence = new Map<string, Record<string, unknown>>();
  const byKey = new Map<string, Record<string, unknown>>();
  const conn = {
    instanceOrgId: '',
    transaction<T>(fn: () => T): T {
      return fn();
    },
    query(sql: string, params: unknown[]): Record<string, unknown>[] {
      if (sql.includes('FROM knowledge_revisions')) {
        const [entryId, revision, orgId, regionId] = params as [string, number, string, string];
        return entryId === 'entry-1' && revision === 1 && orgId === '' && regionId === ''
          ? [{ digest: DIGEST, scope: 'shared' }]
          : [];
      }
      if (sql.includes('WHERE idempotency_key = ? FOR UPDATE')) {
        const row = byKey.get(params[0] as string);
        return row ? [row] : [];
      }
      if (sql.includes('WHERE evidence_id = ? FOR UPDATE')) {
        const row = byEvidence.get(params[0] as string);
        return row ? [row] : [];
      }
      if (sql.includes('WHERE evidence_id = ?')) {
        return byEvidence.has(params[0] as string) ? [{ present: 1 }] : [];
      }
      throw new Error(`UNSTUBBED_SQL: ${sql}`);
    },
    execute(sql: string, params: unknown[]): void {
      if (!sql.startsWith('INSERT INTO knowledge_decision_evidence')) throw new Error(`UNSTUBBED_SQL: ${sql}`);
      const row: Record<string, unknown> = {};
      EVIDENCE_COLUMNS.forEach((column, index) => {
        row[column] = params[index];
      });
      evidenceRows.push(row);
      byEvidence.set(row.evidence_id as string, row);
      byKey.set(row.idempotency_key as string, row);
    },
  };
  return { conn, evidenceRows };
}

function reusedRejected(fn: () => unknown): void {
  assert.throws(fn, /IDEMPOTENCY_KEY_REUSED/);
}

test('PG 撤回首返携带持久原ID绑定 retractsEvidenceId', () => {
  const { conn } = makeConn();
  const a = submitEvidence(conn, evidenceInput('ev-a', 'submit-a'), OPTIONS, RESOLVER).record;
  const first = retractEvidence(conn, a.evidenceId, RETRACT_INPUT, OPTIONS);
  assert.equal(first.duplicate, false);
  assert.equal((first.record as DecisionEvidence).state, 'RETRACTED');
  assert.equal(first.retractsEvidenceId, a.evidenceId);
});

test('PG 同撤回键换目标 B 拒绝且 B 仍有效（反例）', () => {
  const { conn, evidenceRows } = makeConn();
  const a = submitEvidence(conn, evidenceInput('ev-a', 'submit-a'), OPTIONS, RESOLVER).record;
  const b = submitEvidence(conn, evidenceInput('ev-b', 'submit-b'), OPTIONS, RESOLVER).record;
  retractEvidence(conn, a.evidenceId, RETRACT_INPUT, OPTIONS);
  reusedRejected(() => retractEvidence(conn, b.evidenceId, RETRACT_INPUT, OPTIONS));
  assert.equal(evidenceRows.some((row) => row.retracts_evidence_id === b.evidenceId), false);
  const rowB = evidenceRows.find((row) => row.evidence_id === b.evidenceId);
  assert.equal(rowB?.state, 'ACTIVE');
});

test('PG 同原目标重放返回同一撤回号与原ID', () => {
  const { conn } = makeConn();
  const a = submitEvidence(conn, evidenceInput('ev-a', 'submit-a'), OPTIONS, RESOLVER).record;
  const first = retractEvidence(conn, a.evidenceId, RETRACT_INPUT, OPTIONS);
  const replay = retractEvidence(conn, a.evidenceId, RETRACT_INPUT, OPTIONS);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.record.evidenceId, first.record.evidenceId);
  assert.equal(replay.retractsEvidenceId, a.evidenceId);
});

test('PG 撤回键撞普通提交行（缺绑定）拒绝且原行不动', () => {
  const { conn, evidenceRows } = makeConn();
  const x = submitEvidence(conn, evidenceInput('ev-x', 'shared-key'), OPTIONS, RESOLVER).record;
  reusedRejected(() => retractEvidence(
    conn,
    x.evidenceId,
    { idempotencyKey: 'shared-key', sourceEventId: 'retract-src-1', observedAt: OBSERVED_AT },
    OPTIONS,
  ));
  const rowX = evidenceRows.find((row) => row.evidence_id === x.evidenceId);
  assert.equal(rowX?.state, 'ACTIVE');
  assert.equal(rowX?.retracts_evidence_id ?? null, null);
  assert.equal(evidenceRows.length, 1);
});

test('PG 普通提交重放不退化、响应无 retractsEvidenceId 字段', () => {
  const { conn } = makeConn();
  const input = evidenceInput('ev-x', 'submit-x');
  const first = submitEvidence(conn, input, OPTIONS, RESOLVER);
  const replay = submitEvidence(conn, input, OPTIONS, RESOLVER);
  assert.equal(first.duplicate, false);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.record.evidenceId, first.record.evidenceId);
  assert.equal('retractsEvidenceId' in first, false);
  assert.equal('retractsEvidenceId' in replay, false);
});

test('内存账 撤回首返携带持久原ID绑定 retractsEvidenceId', () => {
  const ledger = createDecisionEvidenceLedger({ resolveKnowledge: RESOLVER, resolveKnowledgeRevision: REVISION_RESOLVER });
  const a = ledger.submit(evidenceInput('ev-a', 'submit-a'), OPTIONS).record;
  const first = ledger.retract(a.evidenceId, RETRACT_INPUT, OPTIONS);
  assert.equal(first.duplicate, false);
  assert.equal(first.record.state, 'RETRACTED');
  assert.equal(first.retractsEvidenceId, a.evidenceId);
});

test('内存账 同撤回键换目标 B 拒绝且 B 仍有效（反例）', () => {
  const ledger = createDecisionEvidenceLedger({ resolveKnowledge: RESOLVER, resolveKnowledgeRevision: REVISION_RESOLVER });
  const a = ledger.submit(evidenceInput('ev-a', 'submit-a'), OPTIONS).record;
  const b = ledger.submit(evidenceInput('ev-b', 'submit-b'), OPTIONS).record;
  ledger.retract(a.evidenceId, RETRACT_INPUT, OPTIONS);
  reusedRejected(() => ledger.retract(b.evidenceId, RETRACT_INPUT, OPTIONS));
  assert.equal(ledger.get(b.evidenceId)?.state, 'ACTIVE');
  assert.equal(ledger.effectView({ businessObjectId: 'field-1' }).every((row) => row.evidenceId !== b.evidenceId || row.retracted === false), true);
});

test('内存账 同原目标重放返回同一撤回号与原ID', () => {
  const ledger = createDecisionEvidenceLedger({ resolveKnowledge: RESOLVER, resolveKnowledgeRevision: REVISION_RESOLVER });
  const a = ledger.submit(evidenceInput('ev-a', 'submit-a'), OPTIONS).record;
  const first = ledger.retract(a.evidenceId, RETRACT_INPUT, OPTIONS);
  const replay = ledger.retract(a.evidenceId, RETRACT_INPUT, OPTIONS);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.record.evidenceId, first.record.evidenceId);
  assert.equal(replay.retractsEvidenceId, a.evidenceId);
});

test('内存账 撤回键撞普通提交行（缺绑定）拒绝且原行不动', () => {
  const ledger = createDecisionEvidenceLedger({ resolveKnowledge: RESOLVER, resolveKnowledgeRevision: REVISION_RESOLVER });
  const x = ledger.submit(evidenceInput('ev-x', 'shared-key'), OPTIONS).record;
  reusedRejected(() => ledger.retract(
    x.evidenceId,
    { idempotencyKey: 'shared-key', sourceEventId: 'retract-src-1', observedAt: OBSERVED_AT },
    OPTIONS,
  ));
  assert.equal(ledger.get(x.evidenceId)?.state, 'ACTIVE');
});

test('内存账 普通提交重放不退化、响应无 retractsEvidenceId 字段', () => {
  const ledger = createDecisionEvidenceLedger({ resolveKnowledge: RESOLVER, resolveKnowledgeRevision: REVISION_RESOLVER });
  const input = evidenceInput('ev-x', 'submit-x');
  const first = ledger.submit(input, OPTIONS);
  const replay = ledger.submit(input, OPTIONS);
  assert.equal(first.duplicate, false);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.record.evidenceId, first.record.evidenceId);
  assert.equal('retractsEvidenceId' in first, false);
  assert.equal('retractsEvidenceId' in replay, false);
});

test('内存账 普通提交撞撤回键（命中行带撤回绑定）显式拒绝', () => {
  const ledger = createDecisionEvidenceLedger({ resolveKnowledge: RESOLVER, resolveKnowledgeRevision: REVISION_RESOLVER });
  const a = ledger.submit(evidenceInput('ev-a', 'submit-a'), OPTIONS).record;
  ledger.retract(a.evidenceId, RETRACT_INPUT, OPTIONS);
  reusedRejected(() => ledger.submit(evidenceInput('ev-z', RETRACT_KEY), OPTIONS));
  assert.equal(ledger.get(a.evidenceId)?.state, 'ACTIVE');
});

test('PG 普通提交撞撤回键（命中行带撤回绑定）显式拒绝', () => {
  const { conn, evidenceRows } = makeConn();
  const a = submitEvidence(conn, evidenceInput('ev-a', 'submit-a'), OPTIONS, RESOLVER).record;
  retractEvidence(conn, a.evidenceId, RETRACT_INPUT, OPTIONS);
  reusedRejected(() => submitEvidence(conn, evidenceInput('ev-z', RETRACT_KEY), OPTIONS, RESOLVER));
  const retractionRow = evidenceRows.find((row) => row.idempotency_key === RETRACT_KEY);
  assert.equal(retractionRow?.retracts_evidence_id, a.evidenceId);
  assert.equal(evidenceRows.some((row) => row.evidence_id === 'ev-z'), false);
});

test('PG 损坏行（ACTIVE 带撤回绑定）同指纹重放显式拒绝', () => {
  const { conn, evidenceRows } = makeConn();
  submitEvidence(conn, evidenceInput('ev-x', 'submit-x'), OPTIONS, RESOLVER);
  // 模拟持久层不变量被破坏：ACTIVE 行带 retracts_evidence_id（普通行为该列必 NULL）。
  const corrupted = evidenceRows.find((row) => row.evidence_id === 'ev-x');
  assert.ok(corrupted);
  corrupted.retracts_evidence_id = 'ev-ghost';
  reusedRejected(() => submitEvidence(conn, evidenceInput('ev-x', 'submit-x'), OPTIONS, RESOLVER));
});
