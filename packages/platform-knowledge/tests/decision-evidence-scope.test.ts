// DE04/CR01-03：决策证据原始可信域纯非 PG 用例（内存账本 + 域匹配纯函数；PG 用例另见 decision-evidence-pg.test.mjs，只写不跑）。
// 覆盖：未绑定 NULL/undefined 永不命中、'' 无区域合法域与未绑定区分、跨区提交/重放/撤回/回执拒绝、
// 同区回执/效果正例、账本受信域与提交/撤回 options 一致性、非法域 token 拒绝。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DECISION_EVIDENCE_INVALID,
  DECISION_EVIDENCE_SCHEMA_VERSION,
  createDecisionEvidenceLedger,
  matchesDecisionDomain,
  parseTrustedRegionContext,
  resolveDecisionDomain,
  type DecisionEvidence,
  type NextRoundReceipt,
} from '../src/feedback/decision-evidence-v1.js';
import {
  NEXT_ROUND_AUTHORITY_INVALID,
  type NextRoundAuthorityRecord,
} from '../src/feedback/next-round-authority.js';

const NOW = '2026-12-22T12:00:00.000Z';
const ROLE = 'clinical.dm';
const PROJECT = 'proj-1';
const KNOWLEDGE_DIGEST = 'a'.repeat(64);
const ARTIFACT_DIGEST = 'b'.repeat(64);

function makeInput(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: DECISION_EVIDENCE_SCHEMA_VERSION,
    idempotencyKey: 'scope-idem-1',
    runId: 'run-1',
    projectId: PROJECT,
    scenarioId: 'dvp.produce',
    target: {
      objectType: 'field', businessObjectId: 'form-syn-1', version: 'edc-2.1', revision: 3,
      sha256: ARTIFACT_DIGEST, visitId: 'V1', formId: 'F1', fieldName: 'AGE',
    },
    knowledgeRef: { entryId: 'knw-syn-1', revision: 2, contentDigest: KNOWLEDGE_DIGEST, scope: 'project' },
    decision: 'ADOPTED',
    reasonCode: 'APPLICABLE',
    rationale: '合成夹具：原始域隔离用例',
    nextRoundCheck: { plannedRoundId: 'round-2', criterionId: 'crit-1', status: 'PENDING' },
    usageEvents: [],
    observedAt: '2026-12-22T10:00:00.000Z',
    sourceEventId: 'evt-scope-1',
    state: 'ACTIVE',
    ...patch,
  };
}

function options(patch: Record<string, unknown> = {}): { trustedRole: string; trustedProjectId: string; now: string } {
  return { trustedRole: ROLE, trustedProjectId: PROJECT, now: NOW, ...patch };
}

function makeAuthorityLedger(optionsPatch: Record<string, unknown> = {}) {
  const records = new Map<string, NextRoundAuthorityRecord>();
  const ledger = createDecisionEvidenceLedger({
    resolveKnowledge: (entryId) => entryId === 'knw-syn-1'
      ? { revision: 2, contentDigest: KNOWLEDGE_DIGEST, scope: 'project' }
      : undefined,
    nextRoundAuthority: { lookupReceipt: (receiptId) => records.get(receiptId) },
    ...optionsPatch,
  });
  return { ledger, records };
}

function authorityRecord(record: DecisionEvidence, receipt: NextRoundReceipt, patch: Partial<NextRoundAuthorityRecord> = {}): NextRoundAuthorityRecord {
  return {
    receiptId: receipt.receiptId,
    evidenceId: record.evidenceId,
    projectId: record.projectId,
    orgId: 'org-1',
    regionId: 'r-a',
    target: record.target,
    knowledgeRef: record.knowledgeRef,
    runId: 'run-next-1',
    plannedRoundId: record.nextRoundCheck.plannedRoundId,
    criterionId: record.nextRoundCheck.criterionId,
    outcome: receipt.outcome,
    observedAt: receipt.observedAt,
    source: 'next-round-suite',
    status: 'VALID',
    ...patch,
  };
}

test('DE04 域解析与匹配：未绑定 NULL/undefined 永不命中，合法空串域可命中', () => {
  assert.deepEqual(resolveDecisionDomain(undefined, undefined), { orgId: '', regionId: '' });
  assert.deepEqual(resolveDecisionDomain('org-1', 'r-a'), { orgId: 'org-1', regionId: 'r-a' });
  assert.deepEqual(resolveDecisionDomain('', ''), { orgId: '', regionId: '' });
  const emptyDomain = resolveDecisionDomain(undefined, undefined);
  const domainA = resolveDecisionDomain('org-1', 'r-a');
  // 旧行未绑定（NULL/undefined）不可命中任何域，包括无区域合法域 ''。
  assert.equal(matchesDecisionDomain(null, null, emptyDomain), false);
  assert.equal(matchesDecisionDomain(undefined, undefined, emptyDomain), false);
  assert.equal(matchesDecisionDomain('', null, emptyDomain), false);
  assert.equal(matchesDecisionDomain(null, '', emptyDomain), false);
  // 新写合法无区域域 '' 与预期 '' 逐字相等才命中；跨区/跨组织不命中。
  assert.equal(matchesDecisionDomain('', '', emptyDomain), true);
  assert.equal(matchesDecisionDomain('', '', domainA), false);
  assert.equal(matchesDecisionDomain('org-1', 'r-b', domainA), false);
  assert.equal(matchesDecisionDomain('org-2', 'r-a', domainA), false);
  assert.equal(matchesDecisionDomain('org-1', 'r-a', domainA), true);
  // 非法域 token 拒绝；受信上下文仍只接受合法 token。
  assert.throws(() => resolveDecisionDomain('bad org', 'r-a'), new RegExp(DECISION_EVIDENCE_INVALID));
  assert.throws(() => resolveDecisionDomain('org-1', 'bad region!'), new RegExp(DECISION_EVIDENCE_INVALID));
  assert.throws(() => resolveDecisionDomain(123 as unknown as string, 'r-a'), new RegExp(DECISION_EVIDENCE_INVALID));
  assert.equal(parseTrustedRegionContext(undefined), undefined);
  assert.throws(() => parseTrustedRegionContext({ trustedRegion: 'bad region!' }), new RegExp(DECISION_EVIDENCE_INVALID));
});

test('DE04 账本原始域贯穿去重/撤回/回执/效果：跨区提交、重放、撤回、回执均拒绝，同区正例成立', () => {
  const { ledger, records } = makeAuthorityLedger({ trustedOrganizationId: 'org-1', trustedRegion: 'r-a' });
  // 跨区提交拒绝：账本受信域 r-a，options 显式 r-b 不得写入，也不产生记录。
  assert.throws(
    () => ledger.submit(makeInput({ idempotencyKey: 'scope-cross-submit' }), options({ trustedRegion: 'r-b' })),
    new RegExp(DECISION_EVIDENCE_INVALID),
  );
  assert.equal(ledger.list().length, 0);
  // 同区正例：受信域一致受理；记录正文不携带 orgId/region（域只在服务端绑定）。
  const { record } = ledger.submit(makeInput({ idempotencyKey: 'scope-a-1' }), options({ trustedRegion: 'r-a' }));
  assert.equal(Object.hasOwn(record, 'region'), false);
  assert.equal(Object.hasOwn(record, 'orgId'), false);
  // 同区幂等重放命中；跨区同键重放（含同内容）拒绝，不得返回原编号或新增记录。
  const replay = ledger.submit(makeInput({ idempotencyKey: 'scope-a-1' }), options({ trustedRegion: 'r-a' }));
  assert.equal(replay.duplicate, true);
  assert.equal(replay.record.evidenceId, record.evidenceId);
  assert.throws(
    () => ledger.submit(makeInput({ idempotencyKey: 'scope-a-1' }), options({ trustedRegion: 'r-b' })),
    new RegExp(DECISION_EVIDENCE_INVALID),
  );
  assert.equal(ledger.list().length, 1);
  // 跨区撤回拒绝且不改变原记录；同区撤回受理并沿用原域派生 RETRACTED 行。
  assert.throws(
    () => ledger.retract(record.evidenceId, {
      idempotencyKey: 'scope-retract-b', sourceEventId: 'evt-scope-b', observedAt: NOW,
    }, options({ trustedRegion: 'r-b' })),
    new RegExp(DECISION_EVIDENCE_INVALID),
  );
  assert.equal(ledger.list().length, 1);
  // 回执：权威记录区域 r-b 不得背书 r-a 决定；r-a 合法回执受理并产生 IMPROVED。
  const receipt: NextRoundReceipt = {
    evidenceId: record.evidenceId, plannedRoundId: 'round-2', criterionId: 'crit-1',
    outcome: 'IMPROVED', receiptId: 'rc-scope-a', observedAt: '2026-12-22T11:00:00.000Z',
  };
  records.set('rc-scope-a', authorityRecord(record, receipt, { regionId: 'r-b' }));
  assert.throws(() => ledger.recordNextRoundReceipt(receipt), new RegExp(NEXT_ROUND_AUTHORITY_INVALID));
  assert.equal(ledger.effectView({ projectId: PROJECT })[0].effect, 'NOT_PROVEN');
  records.set('rc-scope-a', authorityRecord(record, receipt, { regionId: 'r-a' }));
  ledger.recordNextRoundReceipt(receipt);
  assert.equal(ledger.effectView({ projectId: PROJECT })[0].effect, 'IMPROVED');
  // 同区撤回后效果回退 NOT_PROVEN；撤回行仍不可补回执。
  const { record: retracted } = ledger.retract(record.evidenceId, {
    idempotencyKey: 'scope-retract-a', sourceEventId: 'evt-scope-a', observedAt: NOW,
  }, options({ trustedRegion: 'r-a' }));
  assert.equal(retracted.state, 'RETRACTED');
  assert.equal(ledger.effectView({ projectId: PROJECT }).find((row) => row.evidenceId === record.evidenceId)?.effect, 'NOT_PROVEN');
  assert.throws(() => ledger.recordNextRoundReceipt(receipt), new RegExp(DECISION_EVIDENCE_INVALID));
});

test('DE04 无区域合法域与未绑定区分：默认账本拒绝隐式跨区，无区域域回执可成立', () => {
  const { ledger, records } = makeAuthorityLedger();
  // 默认账本域为 ''；显式带 r-a 的提交属于跨区，拒绝（不能把 r-a 决定写入 '' 域）。
  assert.throws(
    () => ledger.submit(makeInput({ idempotencyKey: 'scope-zero-cross' }), options({ trustedRegion: 'r-a' })),
    new RegExp(DECISION_EVIDENCE_INVALID),
  );
  const { record } = ledger.submit(makeInput({ idempotencyKey: 'scope-zero-1' }), options());
  const receipt: NextRoundReceipt = {
    evidenceId: record.evidenceId, plannedRoundId: 'round-2', criterionId: 'crit-1',
    outcome: 'IMPROVED', receiptId: 'rc-scope-zero', observedAt: '2026-12-22T11:00:00.000Z',
  };
  // 权威记录必须落在 '' 合法域；r-a/r-b 记录不得背书 '' 域决定。
  records.set('rc-scope-zero', authorityRecord(record, receipt, { orgId: '', regionId: 'r-a' }));
  assert.throws(() => ledger.recordNextRoundReceipt(receipt), new RegExp(NEXT_ROUND_AUTHORITY_INVALID));
  records.set('rc-scope-zero', authorityRecord(record, receipt, { orgId: '', regionId: '' }));
  ledger.recordNextRoundReceipt(receipt);
  assert.equal(ledger.effectView({ projectId: PROJECT })[0].effect, 'IMPROVED');
});

test('DE06 撤回查询域限定：缺省只命中同组织无区、不回退非空区，SQL 双行同域绑定拒绝 NULL/跨域', async () => {
  const { isEvidenceRetracted } = await import('../src/pg/store/decision-evidence.js');
  const lookups: { sql: string; params: unknown[] }[] = [];
  let result: unknown[] = [];
  const conn = {
    instanceOrgId: undefined as string | undefined,
    query(sql: string, params: unknown[]): unknown[] {
      lookups.push({ sql, params });
      return result;
    },
  };
  type LooseTrusted = { trustedRegion?: string; orgId?: string };
  const lookup = (instanceOrgId: string | undefined, evidenceId: string, trusted?: LooseTrusted): boolean => {
    conn.instanceOrgId = instanceOrgId;
    lookups.length = 0;
    return isEvidenceRetracted(conn as never, evidenceId, trusted as never);
  };
  // 缺省（无 trustedRegion）：org 取实例组织，region 固定 '' 无区——绝不回退/推断非空区。
  result = [];
  assert.equal(lookup('org-1', 'ev-1'), false);
  assert.deepEqual(lookups[0].params, ['ev-1', 'org-1', '']);
  assert.equal(lookup(undefined, 'ev-1'), false);
  assert.deepEqual(lookups[0].params, ['ev-1', '', '']);
  // 显式受信 region：参数逐字取该值；命中只由同域绑定行决定。
  result = [{ hit: 1 }];
  assert.equal(lookup('org-1', 'ev-1', { trustedRegion: 'r-a' }), true);
  assert.deepEqual(lookups[0].params, ['ev-1', 'org-1', 'r-a']);
  // SQL 绑定检查：撤回行与目标原行均须显式同域（org_id/region_id 用 = 比较，NULL 恒不成立）。
  const sql = lookups[0].sql;
  assert.match(sql, /FROM knowledge_decision_evidence AS r JOIN knowledge_decision_evidence AS o/);
  assert.match(sql, /o\.evidence_id = r\.retracts_evidence_id/);
  assert.match(sql, /o\.org_id = r\.org_id AND o\.region_id = r\.region_id/);
  assert.match(sql, /r\.retracts_evidence_id = \? AND r\.org_id = \? AND r\.region_id = \?/);
  assert.doesNotMatch(sql, /COALESCE|IS NOT DISTINCT/i);
  // 调用者自报组织/未知键/非法 region：封闭解析拒绝且不执行查询。
  assert.throws(() => lookup('org-1', 'ev-1', { orgId: 'evil' }), new RegExp(DECISION_EVIDENCE_INVALID));
  assert.equal(lookups.length, 0);
  assert.throws(() => lookup('org-1', 'ev-1', { trustedRegion: 'bad region!' }), new RegExp(DECISION_EVIDENCE_INVALID));
  assert.equal(lookups.length, 0);
  // CR02 无区兼容不推断有区：默认 '' 域不命中非空区行。
  const emptyDomain = resolveDecisionDomain(undefined, undefined);
  assert.equal(matchesDecisionDomain('', 'r-a', emptyDomain), false);
  assert.equal(matchesDecisionDomain('org-1', '', emptyDomain), false);
});
