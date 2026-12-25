// AP17P1：知识存储受信域次轮回执只读投影（纯内存伪造连接，无 PG / 无网络 / 无写路径）。
// 覆盖：受信域跨域、撤回、无权威、过期、异步、篡改、重复/多义、严格六键与二次重验、域标量捕获、类入口。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DECISION_EVIDENCE_INVALID,
  type NextRoundReceipt,
} from '../src/feedback/decision-evidence-v1.js';
import type { NextRoundAuthorityLookup, NextRoundAuthorityRecord } from '../src/feedback/next-round-authority.js';
import type { PgKnowledgeConn } from '../src/pg/store/connection.js';
import {
  bindTrustedNextRoundReceiptReader,
  knowledgeOwnedByTrustedProject,
  recordNextRoundReceipt,
  retractEvidence,
  submitEvidence,
  type TrustedNextRoundReceiptsScope,
} from '../src/pg/store/decision-evidence.js';
import { PgKnowledgeStore } from '../src/pg/pg-knowledge-store.js';

const PROJECT = 'proj-1';
const REGION = 'r-a';
const ORG = 'org-1';
const ARTIFACT_SHA = 'a'.repeat(64);
const KNOWLEDGE_DIGEST = 'b'.repeat(64);
const TARGET = { objectType: 'rule', businessObjectId: 'rule-1', version: 'v1', revision: 3, sha256: ARTIFACT_SHA } as const;
const KNOWLEDGE_REF = { entryId: 'kn-1', revision: 2, contentDigest: KNOWLEDGE_DIGEST, scope: 'project' } as const;
const BASE_RECEIPT: NextRoundReceipt = {
  evidenceId: 'ev-1',
  plannedRoundId: 'round-2',
  criterionId: 'crit-1',
  outcome: 'IMPROVED',
  receiptId: 'rc-1',
  observedAt: '2026-12-22T11:00:00.000Z',
};

function evidenceRow(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 'decision-evidence/v1',
    evidence_id: 'ev-1',
    idempotency_key: 'idem-1',
    run_id: 'run-1',
    project_id: PROJECT,
    scenario_id: 'sc-1',
    role_id: 'dm',
    target_object_type: 'rule',
    target_business_object_id: 'rule-1',
    target_version: 'v1',
    target_revision: 3,
    target_sha256: ARTIFACT_SHA,
    target_visit_id: null,
    target_form_id: null,
    target_field_name: null,
    knowledge_entry_id: 'kn-1',
    knowledge_revision: 2,
    knowledge_content_digest: KNOWLEDGE_DIGEST,
    knowledge_scope: 'project',
    decision: 'ADOPTED',
    reason_code: 'APPLICABLE',
    rationale: 'synthetic fixture',
    next_round_planned_round_id: 'round-2',
    next_round_criterion_id: 'crit-1',
    next_round_status: 'PENDING',
    usage_events: '[]',
    correction_id: null,
    retracts_evidence_id: null,
    observed_at: '2026-12-22T10:00:00.000Z',
    source_event_id: 'src-1',
    state: 'ACTIVE',
    org_id: ORG,
    region_id: REGION,
    receipt_receipt_id: 'rc-1',
    receipt_outcome: 'IMPROVED',
    receipt_observed_at: '2026-12-22T11:00:00.000Z',
    receipt_planned_round_id: 'round-2',
    receipt_criterion_id: 'crit-1',
    receipt_count: 1,
    knowledge_count: 1,
    retract_count: 0,
    ...patch,
  };
}

function authorityOf(
  receipt: NextRoundReceipt = BASE_RECEIPT,
  patch: Partial<NextRoundAuthorityRecord> = {},
): NextRoundAuthorityRecord {
  return {
    receiptId: receipt.receiptId,
    evidenceId: receipt.evidenceId,
    projectId: PROJECT,
    orgId: ORG,
    regionId: REGION,
    target: { ...TARGET },
    knowledgeRef: { ...KNOWLEDGE_REF },
    runId: 'run-next-1',
    plannedRoundId: receipt.plannedRoundId,
    criterionId: receipt.criterionId,
    outcome: receipt.outcome,
    observedAt: receipt.observedAt,
    source: 'next-round-suite',
    status: 'VALID',
    ...patch,
  };
}

interface QueryCall { sql: string; params: unknown[] }

/** 只读伪造连接：按 SQL 的受信域/项目/证据等值条件模拟命中，并记录查询；写入口直接拒绝证明零写入。 */
function makeDomainConn(table: Record<string, unknown>[], options: { orgId?: string } = {}) {
  const orgId = 'orgId' in options ? options.orgId : ORG;
  const calls: QueryCall[] = [];
  const conn = {
    instanceOrgId: orgId,
    query(sql: string, params: unknown[] = []): Record<string, unknown>[] {
      calls.push({ sql, params });
      return table.filter((row) => row.evidence_id === params[0] && row.org_id === params[1]
        && row.region_id === params[2] && row.project_id === params[3]);
    },
    execute(): number { throw new Error('READ_ONLY_PROJECTION_WRITE_FORBIDDEN'); },
    transaction<T>(action: () => T): T { return action(); },
    auditRetryLimit: 50,
    anchorState: {},
  };
  return { conn: conn as unknown as PgKnowledgeConn, calls };
}

test('AP17P1 正例：单条同域 SQL、严格六键、至多一个、二次重验不缓存', () => {
  const table = [evidenceRow()];
  const { conn, calls } = makeDomainConn(table);
  const authorityRecords = new Map<string, NextRoundAuthorityRecord>([['rc-1', authorityOf()]]);
  const authority: NextRoundAuthorityLookup = { lookupReceipt: (id) => authorityRecords.get(id) };
  const reader = bindTrustedNextRoundReceiptReader(conn, { projectId: PROJECT, trustedRegion: REGION }, authority);
  const first = reader('ev-1');
  assert.equal(first.length, 1);
  const receipt = first[0];
  assert.deepEqual(Object.keys(receipt).sort(),
    ['criterionId', 'evidenceId', 'observedAt', 'outcome', 'plannedRoundId', 'receiptId']);
  assert.deepEqual(receipt, BASE_RECEIPT);
  assert.equal(Object.isFrozen(receipt), true);
  // 单条一致 SQL：同域同项目 ACTIVE ADOPTED 未撤回 + 唯一回执 + 对应知识修订，参数只用服务端受信域。
  assert.equal(calls.length, 1);
  const { sql, params } = calls[0];
  assert.deepEqual(params, ['ev-1', ORG, REGION, PROJECT]);
  assert.match(sql, /e\.org_id = \? AND e\.region_id = \?/);
  assert.match(sql, /e\.project_id = \?/);
  assert.match(sql, /e\.state = 'ACTIVE'/);
  assert.match(sql, /e\.decision = 'ADOPTED'/);
  assert.match(sql, /e\.retracts_evidence_id IS NULL/);
  assert.match(sql, /x\.retracts_evidence_id = e\.evidence_id/);
  assert.match(sql, /x\.org_id = e\.org_id AND x\.region_id = e\.region_id/);
  assert.match(sql, /FROM knowledge_decision_receipt AS r2/);
  assert.match(sql, /COUNT\(\*\) FROM knowledge_revisions AS k/);
  assert.match(sql, /COALESCE\(k\.org_id, ''\) = e\.org_id AND COALESCE\(k\.region, ''\) = e\.region_id/);
  assert.match(sql, /lower\(k\.digest\) = lower\(e\.knowledge_content_digest\)/);
  assert.doesNotMatch(sql, /COALESCE\((?:e|x)\.(?:org_id|region_id)/);
  // 二次读取不缓存：权威撤回后再次读取即无证明，且重新查库、重新查证。
  authorityRecords.set('rc-1', authorityOf(BASE_RECEIPT, { status: 'REVOKED' }));
  assert.deepEqual(reader('ev-1'), []);
  assert.equal(calls.length, 2);
});

test('AP17P1 受信域：跨域/跨项目不命中，project 与 region 必填非空，org 只取 conn', () => {
  const table = [evidenceRow()];
  const authority: NextRoundAuthorityLookup = { lookupReceipt: () => authorityOf() };
  // 跨 region：绑定 r-b 与行域不符，不返回证明，SQL 参数仍为显式受信 r-b。
  const crossRegion = makeDomainConn(table);
  const readerB = bindTrustedNextRoundReceiptReader(crossRegion.conn, { projectId: PROJECT, trustedRegion: 'r-b' }, authority);
  assert.deepEqual(readerB('ev-1'), []);
  assert.deepEqual(crossRegion.calls[0].params, ['ev-1', ORG, 'r-b', PROJECT]);
  // 跨 org：conn 实例组织与行不符不命中。
  const crossOrg = makeDomainConn([evidenceRow({ org_id: 'org-2' })], { orgId: ORG });
  const readerOrg = bindTrustedNextRoundReceiptReader(crossOrg.conn, { projectId: PROJECT, trustedRegion: REGION }, authority);
  assert.deepEqual(readerOrg('ev-1'), []);
  // 跨项目：行属 proj-2，绑定 proj-1 不命中。
  const crossProject = makeDomainConn([evidenceRow({ project_id: 'proj-2' })]);
  const readerProject = bindTrustedNextRoundReceiptReader(crossProject.conn, { projectId: PROJECT, trustedRegion: REGION }, authority);
  assert.deepEqual(readerProject('ev-1'), []);
  // org 只取 conn：实例组织未绑定为 '' 合法域时按 '' 查询（未绑定 NULL 行仍不命中）。
  const emptyOrg = makeDomainConn([evidenceRow({ org_id: '', region_id: REGION })], { orgId: undefined });
  const readerEmptyOrg = bindTrustedNextRoundReceiptReader(emptyOrg.conn, { projectId: PROJECT, trustedRegion: REGION },
    { lookupReceipt: () => authorityOf(BASE_RECEIPT, { orgId: '' }) });
  assert.equal(readerEmptyOrg('ev-1').length, 1);
  assert.deepEqual(emptyOrg.calls[0].params, ['ev-1', '', REGION, PROJECT]);
  // 缺失/非法域与自报 org 拒绝（封闭键）：绑定阶段即抛且不查询。
  const badScopes: unknown[] = [
    undefined,
    null,
    {},
    { projectId: PROJECT },
    { trustedRegion: REGION },
    { projectId: '', trustedRegion: REGION },
    { projectId: PROJECT, trustedRegion: '' },
    { projectId: 'bad project', trustedRegion: REGION },
    { projectId: PROJECT, trustedRegion: 'bad region!' },
    { projectId: PROJECT, trustedRegion: REGION, orgId: 'org-evil' },
    { projectId: 42, trustedRegion: REGION },
  ];
  for (const bad of badScopes) {
    const probe = makeDomainConn(table);
    assert.throws(
      () => bindTrustedNextRoundReceiptReader(probe.conn, bad as TrustedNextRoundReceiptsScope, authority),
      new RegExp(DECISION_EVIDENCE_INVALID),
    );
    assert.equal(probe.calls.length, 0);
  }
  // 构造时捕获域标量：绑定后外部对象变更不影响查询域；非法 evidenceId 拒绝且不查询。
  const scope = { projectId: PROJECT, trustedRegion: REGION };
  const captured = makeDomainConn(table);
  const reader = bindTrustedNextRoundReceiptReader(captured.conn, scope, authority);
  scope.projectId = 'proj-evil';
  scope.trustedRegion = 'r-evil';
  assert.equal(reader('ev-1').length, 1);
  assert.deepEqual(captured.calls[0].params, ['ev-1', ORG, REGION, PROJECT]);
  assert.throws(() => reader('bad evidence!'), new RegExp(DECISION_EVIDENCE_INVALID));
  assert.equal(captured.calls.length, 1);
});

test('AP17P1 撤回/无证据/多义/缺修订/非采用不返回证明，且不写库', () => {
  const authority: NextRoundAuthorityLookup = { lookupReceipt: () => authorityOf() };
  const cases: Array<{ name: string; table: Record<string, unknown>[] }> = [
    { name: '无证据', table: [] },
    { name: '撤回行引用（retract_count=1）', table: [evidenceRow({ retract_count: 1 })] },
    { name: '原行已 RETRACTED', table: [evidenceRow({ state: 'RETRACTED' })] },
    { name: '未采用 REJECTED', table: [evidenceRow({ decision: 'REJECTED' })] },
    { name: '缺回执（receipt_count=0）', table: [evidenceRow({
      receipt_count: 0, receipt_receipt_id: null, receipt_outcome: null,
      receipt_observed_at: null, receipt_planned_round_id: null, receipt_criterion_id: null,
    })] },
    { name: '重复/歧义回执（返回两行）', table: [evidenceRow(), evidenceRow({ receipt_receipt_id: 'rc-2' })] },
    { name: '多义回执计数（receipt_count=2）', table: [evidenceRow({ receipt_count: 2 })] },
    { name: '缺知识修订（knowledge_count=0）', table: [evidenceRow({ knowledge_count: 0 })] },
    { name: '多知识修订（knowledge_count=2）', table: [evidenceRow({ knowledge_count: 2 })] },
    { name: '轮次 criterion 不符', table: [evidenceRow({ receipt_criterion_id: 'crit-x' })] },
    { name: '轮次 plannedRoundId 不符', table: [evidenceRow({ receipt_planned_round_id: 'round-x' })] },
  ];
  for (const item of cases) {
    const { conn, calls } = makeDomainConn(item.table);
    const reader = bindTrustedNextRoundReceiptReader(conn, { projectId: PROJECT, trustedRegion: REGION }, authority);
    assert.deepEqual(reader('ev-1'), [], item.name);
    assert.equal(calls.length, 1, item.name);
  }
});

test('AP17P1 权威：无权威、过期、异步、篡改、同轮、源回显不返回证明；异常不吞', async () => {
  const readerFor = (authority: NextRoundAuthorityLookup | undefined, row = evidenceRow()) => {
    const { conn, calls } = makeDomainConn([row]);
    return {
      reader: bindTrustedNextRoundReceiptReader(conn, { projectId: PROJECT, trustedRegion: REGION }, authority),
      calls,
    };
  };
  // 无权威：UNWIRED → 无证明。
  assert.deepEqual(readerFor(undefined).reader('ev-1'), []);
  // 过期：回执时间早于决策时间 → 无证明（即使权威记录自洽）。
  const expiredReceipt: NextRoundReceipt = { ...BASE_RECEIPT, observedAt: '2026-12-22T09:00:00.000Z' };
  assert.deepEqual(
    readerFor({ lookupReceipt: () => authorityOf(expiredReceipt) },
      evidenceRow({ receipt_observed_at: expiredReceipt.observedAt })).reader('ev-1'),
    [],
  );
  // 异步：Promise / thenable / rejected Promise / async 一律无证明且无 unhandledRejection。
  const asyncPorts: NextRoundAuthorityLookup[] = [
    { lookupReceipt: () => Promise.resolve(authorityOf()) as unknown as NextRoundAuthorityRecord },
    { lookupReceipt: () => ({ then: () => undefined }) as unknown as NextRoundAuthorityRecord },
    { lookupReceipt: () => Promise.reject(new Error('rejected-lookup')) as unknown as NextRoundAuthorityRecord },
    { lookupReceipt: (async () => authorityOf()) as unknown as NextRoundAuthorityLookup['lookupReceipt'] },
  ];
  for (const port of asyncPorts) assert.deepEqual(readerFor(port).reader('ev-1'), []);
  await new Promise((resolve) => setImmediate(resolve));
  // 篡改权威记录任一字段/状态/来源/轮次均不返回证明。
  const tampered: Array<Partial<NextRoundAuthorityRecord>> = [
    { status: 'REVOKED' },
    { projectId: 'proj-2' },
    { orgId: 'org-2' },
    { regionId: 'r-b' },
    { outcome: 'NOT_IMPROVED' },
    { plannedRoundId: 'round-x' },
    { criterionId: 'crit-x' },
    { observedAt: '2026-12-22T10:30:00.000Z' },
    { receiptId: 'rc-other' },
    { evidenceId: 'ev-other' },
    { runId: 'run-1' },
    { source: 'src-1' },
    { target: { ...TARGET, sha256: 'c'.repeat(64) } },
    { knowledgeRef: { ...KNOWLEDGE_REF, contentDigest: 'd'.repeat(64) } },
  ];
  for (const patch of tampered) {
    const port: NextRoundAuthorityLookup = { lookupReceipt: () => authorityOf(BASE_RECEIPT, patch) };
    assert.deepEqual(readerFor(port).reader('ev-1'), [], JSON.stringify(patch));
  }
  // 非受控异常原样上抛不吞错。
  const boom: NextRoundAuthorityLookup = { lookupReceipt: () => { throw new Error('authority-backend-down'); } };
  assert.throws(() => readerFor(boom).reader('ev-1'), /authority-backend-down/);
  // 非改善不能变成改善：NOT_IMPROVED 回执按原样六键返回，outcome 不被改写。
  const notImproved: NextRoundReceipt = { ...BASE_RECEIPT, outcome: 'NOT_IMPROVED' };
  const out = readerFor({ lookupReceipt: () => authorityOf(notImproved) },
    evidenceRow({ receipt_outcome: 'NOT_IMPROVED' })).reader('ev-1');
  assert.equal(out.length, 1);
  assert.equal(out[0].outcome, 'NOT_IMPROVED');
  assert.equal('effect' in out[0], false);
});

test('AP17P1 类入口：宿主绑定只读函数不触库、不改 HTTP，域标量在绑定时捕获', () => {
  const { conn, calls } = makeDomainConn([evidenceRow()]);
  const authorityRecords = new Map<string, NextRoundAuthorityRecord>([['rc-1', authorityOf()]]);
  const store = Object.create(PgKnowledgeStore.prototype) as PgKnowledgeStore;
  Object.assign(store as unknown as Record<string, unknown>, {
    conn,
    nextRoundAuthority: { lookupReceipt: (id: string) => authorityRecords.get(id) },
  });
  const scope = { projectId: PROJECT, trustedRegion: REGION };
  const reader = store.trustedNextRoundReceiptsReader(scope);
  assert.equal(typeof reader, 'function');
  assert.equal(calls.length, 0);
  assert.equal(reader('ev-1').length, 1);
  assert.deepEqual(calls[0].params, ['ev-1', ORG, REGION, PROJECT]);
  // 权威即时重验、不缓存：撤回权威后同 reader 二次读取无证明。
  authorityRecords.set('rc-1', authorityOf(BASE_RECEIPT, { status: 'REVOKED' }));
  assert.deepEqual(reader('ev-1'), []);
  assert.equal(calls.length, 2);
  // 类入口同样强制显式非空 project/region。
  assert.throws(() => store.trustedNextRoundReceiptsReader({ projectId: '', trustedRegion: REGION }),
    new RegExp(DECISION_EVIDENCE_INVALID));
});

interface KnowledgeFixtureConn {
  conn: PgKnowledgeConn;
  calls: QueryCall[];
  executes: Array<{ sql: string; params: unknown[] }>;
}

/** EL-09-A5 伪造连接：按 SQL 语义求值（域等值 + project 归属条件 + revision 降序），非只靠正则断言。 */
function makeProjectKnowledgeConn(options: {
  evidence?: Record<string, unknown>[];
  knowledge?: Record<string, unknown>[];
  orgId?: string | null;
} = {}): KnowledgeFixtureConn {
  const evidence = options.evidence ?? [];
  const knowledge = options.knowledge ?? [];
  const instanceOrgId = options.orgId === null ? undefined : options.orgId ?? ORG;
  const calls: QueryCall[] = [];
  const executes: Array<{ sql: string; params: unknown[] }> = [];
  const conn = {
    instanceOrgId,
    query(sql: string, params: unknown[] = []): Record<string, unknown>[] {
      calls.push({ sql, params });
      if (sql.includes('AS knowledge_count')) {
        return evidence
          .filter((row) => row.evidence_id === params[0] && row.org_id === params[1]
            && row.region_id === params[2] && row.project_id === params[3])
          .map((row) => ({
            ...row,
            knowledge_count: knowledge.filter((k) => k.id === row.knowledge_entry_id
              && Number(k.revision) === Number(row.knowledge_revision)
              && String(k.org_id ?? '') === String(row.org_id)
              && String(k.region ?? '') === String(row.region_id)
              && String(k.digest).toLowerCase() === String(row.knowledge_content_digest).toLowerCase()
              && k.scope === row.knowledge_scope
              && (k.scope !== 'project' || k.project_id === row.project_id)).length,
            retract_count: evidence.filter((x) => x.retracts_evidence_id === row.evidence_id
              && x.org_id === row.org_id && x.region_id === row.region_id).length,
          }));
      }
      if (sql.includes('FROM knowledge_decision_evidence WHERE evidence_id = ? FOR UPDATE')) {
        return evidence.filter((row) => row.evidence_id === params[0]);
      }
      if (sql.includes('idempotency_key = ?')) return [];
      if (sql.includes('SELECT 1 AS present FROM knowledge_decision_evidence WHERE evidence_id = ?')) return [];
      if (sql.includes('FROM knowledge_decision_evidence WHERE retracts_evidence_id = ?')) {
        return evidence.filter((row) => row.retracts_evidence_id === params[0]
          && row.org_id === params[1] && row.region_id === params[2]).map(() => ({ hit: 1 }));
      }
      if (sql.includes('FROM knowledge_decision_receipt')) return [];
      if (sql.includes('FROM knowledge_revisions')) {
        if (sql.includes('lower(digest)=?')) {
          return knowledge.filter((k) => k.id === params[0] && Number(k.revision) === Number(params[1])
            && String(k.org_id ?? '') === params[2] && String(k.region ?? '') === params[3]
            && String(k.digest).toLowerCase() === String(params[4]).toLowerCase()
            && k.scope === params[5]
            && (k.scope !== 'project' || k.project_id === params[6])).map(() => ({ present: 1 }));
        }
        if (sql.includes('SELECT digest, scope FROM knowledge_revisions')) {
          return knowledge.filter((k) => k.id === params[0] && Number(k.revision) === Number(params[1])
            && String(k.org_id ?? '') === params[2] && String(k.region ?? '') === params[3]
            && (!sql.includes('project_id = ?') || k.scope !== 'project' || k.project_id === params[4]))
            .map((k) => ({ digest: k.digest, scope: k.scope }));
        }
        if (sql.includes('SELECT revision, digest, scope, project_id, org_id, region FROM knowledge_revisions')) {
          return knowledge.filter((k) => k.id === params[0]
            && String(k.org_id ?? '') === params[1] && String(k.region ?? '') === params[2]
            && (k.scope !== 'project' || k.project_id === params[3]))
            .sort((a, b) => Number(b.revision) - Number(a.revision)).slice(0, 1);
        }
      }
      throw new Error(`UNEXPECTED_SQL: ${sql}`);
    },
    execute(sql: string, params: unknown[] = []): number {
      executes.push({ sql, params });
      return 1;
    },
    transaction<T>(action: () => T): T { return action(); },
  };
  return { conn: conn as unknown as PgKnowledgeConn, calls, executes };
}

function knowledgeRow(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'kn-1', revision: 2, digest: KNOWLEDGE_DIGEST, scope: 'project',
    project_id: PROJECT, org_id: ORG, region: REGION, ...patch,
  };
}

function evidenceInput(knowledgeRef: Record<string, unknown> = KNOWLEDGE_REF): Record<string, unknown> {
  return {
    schemaVersion: 'decision-evidence/v1',
    evidenceId: 'ev-submit-1',
    idempotencyKey: 'idem-submit-1',
    runId: 'run-1',
    projectId: PROJECT,
    scenarioId: 'sc-1',
    target: { ...TARGET },
    knowledgeRef: { ...knowledgeRef },
    decision: 'ADOPTED',
    reasonCode: 'APPLICABLE',
    rationale: 'synthetic fixture',
    nextRoundCheck: { plannedRoundId: 'round-2', criterionId: 'crit-1', status: 'PENDING' },
    usageEvents: [],
    observedAt: '2026-12-22T10:00:00.000Z',
    sourceEventId: 'src-1',
    state: 'ACTIVE',
  };
}

test('EL-09-A5 项目知识归属：project 须非空受信 projectId 逐字一致，shared/plugin 规则不变', () => {
  assert.equal(knowledgeOwnedByTrustedProject({ scope: 'project', projectId: PROJECT }, PROJECT), true);
  assert.equal(knowledgeOwnedByTrustedProject({ scope: 'project', projectId: 'proj-2' }, PROJECT), false);
  assert.equal(knowledgeOwnedByTrustedProject({ scope: 'project', projectId: PROJECT }, undefined), false);
  assert.equal(knowledgeOwnedByTrustedProject({ scope: 'project', projectId: PROJECT }, ''), false);
  assert.equal(knowledgeOwnedByTrustedProject({ scope: 'shared' }, undefined), true);
  assert.equal(knowledgeOwnedByTrustedProject({ scope: 'plugin', projectId: 'proj-2' }, PROJECT), true);
});

test('EL-09-A5 受信项目知识当前修订只读闭包：同项目/异项目/空域/共享/时序/域捕获', () => {
  const storeFor = (knowledge: Record<string, unknown>[], orgId?: string | null) => {
    const { conn, calls } = makeProjectKnowledgeConn({ knowledge, orgId });
    const store = Object.create(PgKnowledgeStore.prototype) as PgKnowledgeStore;
    Object.assign(store as unknown as Record<string, unknown>, { conn });
    return { store, calls };
  };
  // 同项目命中当前修订，SQL 参数只用服务端受信域。
  const same = storeFor([knowledgeRow()]);
  const sameReader = same.store.trustedProjectKnowledgeReader({ projectId: PROJECT, trustedRegion: REGION });
  assert.deepEqual(sameReader('kn-1'), { revision: 2, contentDigest: KNOWLEDGE_DIGEST, scope: 'project' });
  assert.deepEqual(same.calls[0].params, ['kn-1', ORG, REGION, PROJECT]);
  // 同组织异项目 / NULL project_id 的 project 修订不命中。
  for (const patch of [{ project_id: 'proj-2' }, { project_id: null }]) {
    const diff = storeFor([knowledgeRow(patch)]);
    const reader = diff.store.trustedProjectKnowledgeReader({ projectId: PROJECT, trustedRegion: REGION });
    assert.equal(reader('kn-1'), undefined, JSON.stringify(patch));
    assert.equal(diff.calls.length, 1);
  }
  // 共享/插件保持既有范围规则，不按项目扩权也不收窄。
  const shared = storeFor([knowledgeRow({ scope: 'shared', project_id: null })]);
  assert.equal(shared.store.trustedProjectKnowledgeReader({ projectId: PROJECT, trustedRegion: REGION })('kn-1')?.scope, 'shared');
  const plugin = storeFor([knowledgeRow({ scope: 'plugin', project_id: 'proj-2' })]);
  assert.equal(plugin.store.trustedProjectKnowledgeReader({ projectId: PROJECT, trustedRegion: REGION })('kn-1')?.scope, 'plugin');
  // 空域：实例组织未绑定为 '' 合法域，只匹配 org_id '' 行；非空组织行不命中。
  const emptyOrgHit = storeFor([knowledgeRow({ org_id: '', region: REGION })], null);
  const emptyOrgReader = emptyOrgHit.store.trustedProjectKnowledgeReader({ projectId: PROJECT, trustedRegion: REGION });
  assert.equal(emptyOrgReader('kn-1')?.revision, 2);
  assert.deepEqual(emptyOrgHit.calls[0].params, ['kn-1', '', REGION, PROJECT]);
  const emptyOrgMiss = storeFor([knowledgeRow()], null);
  assert.equal(emptyOrgMiss.store.trustedProjectKnowledgeReader({ projectId: PROJECT, trustedRegion: REGION })('kn-1'), undefined);
  // 时序变化：不缓存，知识升级后现查返回新修订。
  const kRows = [knowledgeRow()];
  const temporal = storeFor(kRows);
  const temporalReader = temporal.store.trustedProjectKnowledgeReader({ projectId: PROJECT, trustedRegion: REGION });
  assert.equal(temporalReader('kn-1')?.revision, 2);
  kRows[0] = knowledgeRow({ revision: 3, digest: 'c'.repeat(64) });
  assert.deepEqual(temporalReader('kn-1'), { revision: 3, contentDigest: 'c'.repeat(64), scope: 'project' });
  assert.equal(temporal.calls.length, 2);
  // 绑定阶段封闭校验（缺失/空/未知键）与调用期非法 entryId，均拒绝且不查询。
  const badScopes: unknown[] = [
    undefined, null, {}, { trustedRegion: REGION }, { projectId: '', trustedRegion: REGION },
    { projectId: PROJECT, trustedRegion: '' }, { projectId: PROJECT, trustedRegion: REGION, orgId: 'org-x' },
    { projectId: 'bad project', trustedRegion: REGION }, { projectId: 42, trustedRegion: REGION },
  ];
  for (const bad of badScopes) {
    const probe = storeFor([knowledgeRow()]);
    assert.throws(() => probe.store.trustedProjectKnowledgeReader(bad as never), new RegExp(DECISION_EVIDENCE_INVALID));
    assert.equal(probe.calls.length, 0);
  }
  const captured = storeFor([knowledgeRow()]);
  const scope = { projectId: PROJECT, trustedRegion: REGION };
  const reader = captured.store.trustedProjectKnowledgeReader(scope);
  scope.projectId = 'proj-evil';
  scope.trustedRegion = 'r-evil';
  assert.equal(reader('kn-1')?.revision, 2);
  assert.deepEqual(captured.calls[0].params, ['kn-1', ORG, REGION, PROJECT]);
  assert.throws(() => reader('bad entry!'), new RegExp(DECISION_EVIDENCE_INVALID));
  assert.equal(captured.calls.length, 1);
});

test('EL-09-A5 次轮投影历史修订同项目比较：同项目/异项目/NULL/共享/时序/撤回', () => {
  const authority: NextRoundAuthorityLookup = { lookupReceipt: () => authorityOf() };
  const read = (conn: PgKnowledgeConn) =>
    bindTrustedNextRoundReceiptReader(conn, { projectId: PROJECT, trustedRegion: REGION }, authority)('ev-1');
  const same = makeProjectKnowledgeConn({ evidence: [evidenceRow()], knowledge: [knowledgeRow()] });
  assert.equal(read(same.conn).length, 1);
  const diff = makeProjectKnowledgeConn({ evidence: [evidenceRow()], knowledge: [knowledgeRow({ project_id: 'proj-2' })] });
  assert.deepEqual(read(diff.conn), []);
  const nullProj = makeProjectKnowledgeConn({ evidence: [evidenceRow()], knowledge: [knowledgeRow({ project_id: null })] });
  assert.deepEqual(read(nullProj.conn), []);
  const shared = makeProjectKnowledgeConn({
    evidence: [evidenceRow({ knowledge_scope: 'shared' })],
    knowledge: [knowledgeRow({ scope: 'shared', project_id: 'proj-2' })],
  });
  const sharedReader = bindTrustedNextRoundReceiptReader(shared.conn, { projectId: PROJECT, trustedRegion: REGION },
    { lookupReceipt: () => authorityOf(BASE_RECEIPT, { knowledgeRef: { ...KNOWLEDGE_REF, scope: 'shared' } }) });
  assert.equal(sharedReader('ev-1').length, 1);
  const kRows = [knowledgeRow()];
  const seq = makeProjectKnowledgeConn({ evidence: [evidenceRow()], knowledge: kRows });
  assert.equal(read(seq.conn).length, 1);
  kRows[0] = knowledgeRow({ revision: 3, digest: 'c'.repeat(64) });
  assert.deepEqual(read(seq.conn), []);
  const retracted = makeProjectKnowledgeConn({
    evidence: [evidenceRow(), evidenceRow({ evidence_id: 'ev-ret', idempotency_key: 'idem-ret', retracts_evidence_id: 'ev-1' })],
    knowledge: [knowledgeRow()],
  });
  assert.deepEqual(read(retracted.conn), []);
});

test('EL-09-A5 提交存档核验同项目：project 异项目拒绝、shared 不扩权', () => {
  const options = { trustedRole: 'dm', trustedProjectId: PROJECT, trustedRegion: REGION, now: '2026-12-22T12:00:00.000Z' };
  const resolver = (id: string) => (id === 'kn-1'
    ? { revision: 2, contentDigest: KNOWLEDGE_DIGEST, scope: 'project' as const } : undefined);
  const same = makeProjectKnowledgeConn({ knowledge: [knowledgeRow()] });
  const out = submitEvidence(same.conn, evidenceInput(), options, resolver);
  assert.equal(out.duplicate, false);
  assert.equal(out.record.projectId, PROJECT);
  assert.equal(same.executes.length, 1);
  const diff = makeProjectKnowledgeConn({ knowledge: [knowledgeRow({ project_id: 'proj-2' })] });
  assert.throws(() => submitEvidence(diff.conn, evidenceInput(), options, resolver), new RegExp(DECISION_EVIDENCE_INVALID));
  assert.equal(diff.executes.length, 0);
  const sharedConn = makeProjectKnowledgeConn({ knowledge: [knowledgeRow({ scope: 'shared', project_id: 'proj-9' })] });
  const sharedOut = submitEvidence(sharedConn.conn, evidenceInput({ ...KNOWLEDGE_REF, scope: 'shared' }), options,
    (id: string) => (id === 'kn-1' ? { revision: 2, contentDigest: KNOWLEDGE_DIGEST, scope: 'shared' as const } : undefined));
  assert.equal(sharedOut.duplicate, false);
});

test('EL-09-A5 撤回保留原校验：历史知识异项目/NULL 仍可撤，篡改摘要仍拒绝', () => {
  const options = { trustedRole: 'dm', trustedRegion: REGION, now: '2026-12-22T12:00:00.000Z' };
  const retractInput = (key: string) => ({
    idempotencyKey: key, sourceEventId: 'src-ret', observedAt: '2026-12-22T12:00:00.000Z', rationale: 'retract fixture',
  });
  for (const [index, projectId] of [null, 'proj-2'].entries()) {
    const fixture = makeProjectKnowledgeConn({
      evidence: [evidenceRow()],
      knowledge: [knowledgeRow({ project_id: projectId })],
    });
    const out = retractEvidence(fixture.conn, 'ev-1', retractInput(`idem-ret-${index}`), options);
    assert.equal(out.record.state, 'RETRACTED');
    assert.equal(out.record.projectId, PROJECT);
    assert.equal(fixture.executes.length, 1);
    assert.ok(fixture.executes[0].sql.includes('INSERT INTO knowledge_decision_evidence'));
  }
  const tampered = makeProjectKnowledgeConn({
    evidence: [evidenceRow()],
    knowledge: [knowledgeRow({ digest: 'c'.repeat(64) })],
  });
  assert.throws(() => retractEvidence(tampered.conn, 'ev-1', retractInput('idem-ret-tampered'), options),
    new RegExp(DECISION_EVIDENCE_INVALID));
});

test('EL-09-A5 签发/效果历史修订同项目比较：同项目可签发，异项目拒绝且无写入', () => {
  const authority: NextRoundAuthorityLookup = { lookupReceipt: (id) => (id === 'rc-1' ? authorityOf() : undefined) };
  const trusted = { trustedRegion: REGION };
  const same = makeProjectKnowledgeConn({ evidence: [evidenceRow()], knowledge: [knowledgeRow()] });
  assert.deepEqual(recordNextRoundReceipt(same.conn, BASE_RECEIPT, authority, trusted), BASE_RECEIPT);
  assert.equal(same.executes.length, 1);
  const diff = makeProjectKnowledgeConn({
    evidence: [evidenceRow()],
    knowledge: [knowledgeRow({ project_id: 'proj-2' })],
  });
  assert.throws(() => recordNextRoundReceipt(diff.conn, BASE_RECEIPT, authority, trusted),
    new RegExp(DECISION_EVIDENCE_INVALID));
  assert.equal(diff.executes.length, 0);
});
