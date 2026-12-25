/** AXPC1R 根联测：用 P 侧 tsx 接 K 真工厂（createTrustedPcExportPorts + createCandidateEvidenceExportService）
 *  与 P 真候选受信读宿主（R1 二键链接 + R2 六键投影/十四键权威），验证最小导出输出、真异轮通过、
 *  同轮拒绝；夹具全合成标识，无业务阈值/有效期，不写任何决策正文。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCandidateAuthorityReaderFromBinding } from '../../../packages/platform-control/src/delivery/candidate-authority-reader.ts';
import { createExplicitDecisionStore } from '../../../packages/platform-control/src/delivery/explicit-decision-store.ts';
import { createNextRoundAuthorityStore } from '../../../packages/platform-control/src/delivery/next-round-authority-store.ts';
import { createNextRoundExecutionStore } from '../../../packages/platform-control/src/delivery/next-round-execution-store.ts';
import {
  createCandidateEvidenceExportService,
  createTrustedPcExportPorts,
} from '../../../packages/platform-knowledge/src/learning/candidate-evidence-export.ts';
import { candidateEvidenceDigest } from '../../../packages/platform-knowledge/src/experience/candidate-pattern.ts';

const ORG = 'org1';
const REGION = 'r1';
const TENANT = 't1';
const PROJECT = 'p1';
const SCENE = 's1';
const KID = 'k-1';
const REV = 3;
const DIGEST = 'a'.repeat(64);
const TARGET_SHA = 'b'.repeat(64);
const BASIS_DIGEST = 'c'.repeat(64);
const RUN = 'run-1';
const DECISION_OBS = '2026-01-01T00:00:00.000Z';
const RECEIPT_AT = '2026-01-15T00:00:00.000Z';
const EXEC_COMPLETED = '2026-01-20T00:00:00.000Z';
const EXEC_OBS = '2026-02-01T00:00:00.000Z';
const EXEC_NOW = '2026-02-15T00:00:00.000Z';
const AUTHORITY_NOW = '2026-03-01T00:00:00.000Z';
const SCOPE = { tenantId: TENANT, projectId: PROJECT, orgId: ORG, regionId: REGION };
const EVIDENCE_IDS = ['ev-a', 'ev-b'];

const createFakeDb = () => {
  let tables = {
    explicit_decisions: [],
    explicit_decision_outbox: [],
    explicit_decision_receipt_links: [],
    delivery_final_receipts: [],
    explicit_decision_next_round_authority: [],
    explicit_decision_next_round_execution: [],
  };
  let orgId = null;
  const calls = [];
  const unique23505 = () => Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
  const foreign23503 = () => Object.assign(new Error('insert or update violates foreign key constraint'), { code: '23503' });
  const sameDomain = (row, tenantId, projectId, org, regionId) =>
    row.tenant_id === tenantId && row.project_id === projectId && row.org_id === org && row.region_id === regionId;

  const insertRow = (sql, params) => {
    const match = /^INSERT INTO (\w+)\(([^)]+)\) VALUES\(/.exec(sql);
    if (!match) throw new Error(`unsupported insert: ${sql}`);
    const table = match[1];
    const columns = match[2].split(',').map((column) => column.trim());
    const onConflict = sql.includes('ON CONFLICT DO NOTHING RETURNING');
    const returningMatch = / RETURNING (\w+)$/.exec(sql);
    const row = {};
    columns.forEach((column, index) => { row[column] = params[index]; });
    const rows = tables[table];
    let conflict = false;
    if (table === 'explicit_decisions') {
      conflict = rows.some((item) => item.evidence_id === row.evidence_id)
        || rows.some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
          && item.idempotency_key === row.idempotency_key)
        || (row.retracts_evidence_id !== null && rows.some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
          && item.retracts_evidence_id === row.retracts_evidence_id));
    } else if (table === 'explicit_decision_outbox') {
      if (!tables.explicit_decisions.some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
        && item.evidence_id === row.evidence_id)) throw foreign23503();
      conflict = rows.some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
        && (item.outbox_event_id === row.outbox_event_id
          || (item.evidence_id === row.evidence_id && item.event_type === row.event_type)));
    } else if (table === 'explicit_decision_receipt_links') {
      if (!tables.explicit_decisions.some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
        && item.evidence_id === row.evidence_id)) throw foreign23503();
      conflict = rows.some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
        && item.evidence_id === row.evidence_id)
        || rows.some((item) => item.receipt_id === row.receipt_id);
    } else if (table === 'explicit_decision_next_round_authority') {
      if (!tables.explicit_decisions.some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
        && item.evidence_id === row.evidence_id)) throw foreign23503();
      conflict = rows.some((item) => item.receipt_id === row.receipt_id)
        || rows.some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
          && item.source === row.source);
    } else if (table === 'explicit_decision_next_round_execution') {
      if (!tables.explicit_decisions.some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
        && item.evidence_id === row.evidence_id)) throw foreign23503();
      conflict = rows.some((item) => item.execution_key === row.execution_key)
        || rows.some((item) => item.receipt_id === row.receipt_id)
        || rows.some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
          && item.source === row.source);
    } else {
      return { changes: 1 };
    }
    if (conflict) {
      if (onConflict) return undefined;
      throw unique23505();
    }
    rows.push(row);
    if (returningMatch === null) return { changes: 1 };
    return { [returningMatch[1]]: row[returningMatch[1]] };
  };

  const selectRows = (sql, params) => {
    const from = /FROM (\w+)/.exec(sql);
    if (!from) throw new Error(`unsupported select: ${sql}`);
    const table = from[1];
    let rest = sql.slice(sql.indexOf(' WHERE ') + 7);
    rest = rest.replace(/ FOR UPDATE$/, '');
    let limit = null;
    const limitMatch = / LIMIT (\d+)$/.exec(rest);
    if (limitMatch !== null) {
      limit = Number(limitMatch[1]);
      rest = rest.slice(0, limitMatch.index);
    }
    const orderIndex = rest.indexOf(' ORDER BY ');
    if (orderIndex >= 0) rest = rest.slice(0, orderIndex);
    let paramIndex = 0;
    const predicates = rest.split(' AND ').map((part) => {
      const condition = part.trim();
      if (condition.endsWith('=?')) {
        const column = condition.slice(0, -2).trim();
        const value = params[paramIndex];
        paramIndex += 1;
        return (row) => row[column] === value;
      }
      const literal = /^(\w+)='([^']*)'$/.exec(condition);
      if (literal) {
        const column = literal[1];
        const value = literal[2];
        return (row) => row[column] === value;
      }
      throw new Error(`unsupported where: ${condition}`);
    });
    const filtered = (tables[table] ?? []).filter((row) => predicates.every((predicate) => predicate(row)));
    return limit === null ? filtered : filtered.slice(0, limit);
  };

  const updateRow = (sql, params) => {
    if (sql.startsWith("UPDATE explicit_decision_outbox SET state='DELIVERED', delivered_at=? WHERE ")) {
      const deliveredAt = params[0];
      const [tenantId, projectId, org, regionId, outboxEventId] = params.slice(1);
      const hit = tables.explicit_decision_outbox.find((row) => sameDomain(row, tenantId, projectId, org, regionId)
        && row.outbox_event_id === outboxEventId && row.state === 'PENDING');
      if (hit === undefined) return { changes: 0 };
      hit.state = 'DELIVERED';
      hit.delivered_at = deliveredAt;
      return { changes: 1 };
    }
    if (sql.startsWith("UPDATE explicit_decision_next_round_authority SET status='REVOKED' WHERE ")) {
      const [tenantId, projectId, org, regionId, receiptId] = params;
      const hit = tables.explicit_decision_next_round_authority.find((row) => sameDomain(row, tenantId, projectId, org, regionId)
        && row.receipt_id === receiptId && row.status === 'VALID');
      if (hit === undefined) return { changes: 0 };
      hit.status = 'REVOKED';
      return { changes: 1 };
    }
    throw new Error(`unsupported update: ${sql}`);
  };

  const db = {
    transactionDepth: 0,
    transaction(fn) {
      const snapshot = JSON.parse(JSON.stringify(tables));
      const snapshotOrg = orgId;
      db.transactionDepth += 1;
      try {
        const result = fn();
        db.transactionDepth -= 1;
        return result;
      } catch (error) {
        tables = snapshot;
        orgId = snapshotOrg;
        db.transactionDepth -= 1;
        throw error;
      }
    },
    prepare(sql) {
      const compact = sql.replace(/\s+/g, ' ').trim();
      return {
        run(...params) {
          calls.push({ sql: compact, params });
          if (compact.startsWith('INSERT INTO ')) return insertRow(compact, params) ?? { changes: 0 };
          if (compact.startsWith('UPDATE ')) return updateRow(compact, params);
          throw new Error(`unsupported run: ${compact}`);
        },
        get(...params) {
          calls.push({ sql: compact, params });
          if (compact === "SELECT current_setting('app.org_id', true) AS org_id") return { org_id: orgId };
          if (compact.startsWith("SELECT set_config('app.org_id', ?, true)")) {
            orgId = String(params[0]);
            return {};
          }
          if (compact.startsWith('INSERT INTO ')) return insertRow(compact, params);
          if (compact.startsWith('UPDATE ')) return updateRow(compact, params);
          return selectRows(compact, params)[0];
        },
        all(...params) {
          calls.push({ sql: compact, params });
          return selectRows(compact, params);
        },
      };
    },
  };
  return {
    db,
    get tables() { return tables; },
    setOrgId(value) { orgId = value; },
    calls,
  };
};

const decisionInput = (evidenceId) => ({
  schemaVersion: 'decision-evidence/v1',
  evidenceId,
  idempotencyKey: `idem-${evidenceId}`,
  runId: RUN,
  projectId: PROJECT,
  scenarioId: SCENE,
  target: { objectType: 'artifact', businessObjectId: KID, version: '1', revision: REV, sha256: TARGET_SHA },
  knowledgeRef: { entryId: KID, revision: REV, contentDigest: DIGEST, scope: 'project' },
  decision: 'ADOPTED',
  reasonCode: 'APPLICABLE',
  rationale: 'CLINICAL_BODY_SECRET',
  nextRoundCheck: { plannedRoundId: 'round-2', criterionId: 'crit-1', status: 'PENDING' },
  usageEvents: [{ kind: 'RETRIEVED', eventId: `usage-${evidenceId}`, runId: RUN }],
  observedAt: DECISION_OBS,
  sourceEventId: `src-${evidenceId}`,
  state: 'ACTIVE',
});

const receiptPayload = (receiptId) => ({
  receiptId,
  receiptType: 'final',
  state: 'ACTIVE',
  producerRunId: RUN,
  artifactId: KID,
  revision: 7,
  identity: { tenantId: TENANT, projectId: PROJECT, artifactId: KID, revision: 7 },
  artifact: { path: 'out/final.json', sha256: TARGET_SHA, sizeBytes: 10, mediaType: 'application/json' },
  scope: { orgId: ORG, regionId: REGION, projectId: PROJECT, sceneId: SCENE, formationVersion: '1' },
  createdAt: RECEIPT_AT,
});

const buildFixture = () => {
  const fake = createFakeDb();
  const decisionsStore = createExplicitDecisionStore(fake.db);
  const decisions = new Map();
  const terminals = new Map();
  const comparisons = new Map();
  const executionStore = createNextRoundExecutionStore({
    db: fake.db,
    scope: SCOPE,
    actorId: 'executor-1',
    now: () => EXEC_NOW,
    resolveTerminal: (key) => terminals.get(key),
    resolveComparison: (key) => comparisons.get(key),
  });
  const authorityStore = createNextRoundAuthorityStore({
    db: fake.db,
    scope: SCOPE,
    actorId: 'executor-1',
    now: () => AUTHORITY_NOW,
    resolveExecution: (key) => executionStore.resolveExecution(key),
  });
  const trusted = { actorId: 'actor-1', roleId: 'clinician', now: DECISION_OBS };
  for (const evidenceId of EVIDENCE_IDS) {
    const appended = fake.db.transaction(() => decisionsStore.appendDecision(
      SCOPE, decisionInput(evidenceId), trusted,
    ));
    decisions.set(evidenceId, appended.record);
    const r1ReceiptId = `r1-${evidenceId}`;
    fake.tables.delivery_final_receipts.push({
      receipt_id: r1ReceiptId,
      tenant_id: TENANT,
      project_id: PROJECT,
      artifact_id: KID,
      revision: 7,
      state: 'ACTIVE',
      producer_run_id: RUN,
      artifact_sha256: TARGET_SHA,
      created_at: RECEIPT_AT,
      payload: JSON.stringify(receiptPayload(r1ReceiptId)),
    });
    fake.db.transaction(() => decisionsStore.bindReceipt(SCOPE, {
      evidenceId,
      receiptId: r1ReceiptId,
      runId: RUN,
      artifactId: KID,
      version: '1',
      revision: REV,
      sha256: TARGET_SHA,
      boundAt: RECEIPT_AT,
    }, { actorId: 'actor-1' }));
    const key = `exec-${evidenceId}`;
    const source = `exec-src-${evidenceId}`;
    terminals.set(key, {
      tenantId: TENANT, projectId: PROJECT, orgId: ORG, regionId: REGION,
      runId: 'run-2', source, credential: 'cred-1', evidenceId,
      plannedRoundId: 'round-2', criterionId: 'crit-1', completedAt: EXEC_COMPLETED,
    });
    comparisons.set(key, {
      tenantId: TENANT, projectId: PROJECT, orgId: ORG, regionId: REGION,
      runId: 'run-2', source, credential: 'cred-1', evidenceId,
      receiptId: `r2-${evidenceId}`, plannedRoundId: 'round-2', criterionId: 'crit-1',
      outcome: 'IMPROVED', observedAt: EXEC_OBS, basisRef: 'basis-1', basisContentDigest: BASIS_DIGEST,
    });
    fake.setOrgId(TENANT);
    fake.db.transaction(() => executionStore.recordExecution(key));
    fake.db.transaction(() => authorityStore.recordAuthority(key));
  }
  const reader = createCandidateAuthorityReaderFromBinding({
    binding: { connection: fake.db, transaction: fake.db.transaction },
    scope: SCOPE,
    actorId: 'executor-1',
    now: () => AUTHORITY_NOW,
    resolveTerminal: (key) => terminals.get(key),
    resolveComparison: (key) => comparisons.get(key),
  });
  const pattern = {
    scope: { orgId: ORG, regionId: REGION, projectId: PROJECT, sceneId: SCENE },
    evidenceRefs: EVIDENCE_IDS.map((evidenceId) => ({
      evidenceId,
      digest: candidateEvidenceDigest(decisions.get(evidenceId)),
    })),
    sourceCaseIds: [],
  };
  const knowledge = {
    revision: REV,
    contentDigest: DIGEST,
    scope: 'project',
    state: 'CANDIDATE',
    kind: 'insight',
    orgId: ORG,
    region: REGION,
    pattern,
  };
  const kStore = {
    get: (entryId, revision, tenant) => {
      if (entryId !== KID) return undefined;
      if (tenant && (tenant.orgId !== ORG || tenant.region !== REGION)) return undefined;
      if (revision !== undefined && revision !== REV) return undefined;
      return knowledge;
    },
    decisionEvidenceGet: (evidenceId) => decisions.get(evidenceId),
    decisionEvidenceRetracted: () => false,
    learningCaseGet: () => undefined,
  };
  const serviceFor = (currentRoundId) => {
    const pc = createTrustedPcExportPorts({ pc: reader.pc, scope: reader.scope });
    return createCandidateEvidenceExportService({
      store: kStore,
      pc,
      trustedScope: { orgId: ORG, region: REGION, trustedRegion: '', currentRoundId, projectId: PROJECT },
    });
  };
  const request = {
    principal: { actorId: 'op-1', kind: 'operator', orgId: ORG, region: REGION },
    runId: RUN,
    knowledgeId: KID,
    revision: REV,
  };
  return { fake, reader, serviceFor, request, decisions };
};

test('AXPC1R integration: P trusted reader + K real export factory returns minimal refs on different round', async () => {
  const fixture = buildFixture();
  const service = fixture.serviceFor('round-1');
  const callsBefore = fixture.fake.calls.length;
  const out = await service.exportCandidateEvidence(fixture.request);
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.deepEqual(out.candidate, { knowledgeId: KID, revision: REV, contentDigest: DIGEST });
  assert.equal(out.runId, RUN);
  assert.deepEqual(out.evidenceRefs.map((entry) => entry.evidenceId), EVIDENCE_IDS);
  assert.deepEqual(out.evidenceRefs.map((entry) => entry.nextRoundReceiptId), ['r2-ev-a', 'r2-ev-b']);
  const text = JSON.stringify(out);
  for (const forbidden of ['CLINICAL_BODY_SECRET', 'rationale', 'target', 'knowledgeRef']) {
    assert.ok(!text.includes(forbidden), `response must not include ${forbidden}`);
  }
  assert.equal(fixture.fake.calls.slice(callsBefore).some((call) => /^(INSERT|UPDATE|DELETE)/i.test(call.sql)
    && call.sql.includes('explicit_decision_next_round')), false);
});

test('AXPC1R integration: K real export factory rejects same round through P trusted reader', async () => {
  const fixture = buildFixture();
  const service = fixture.serviceFor('round-2');
  const out = await service.exportCandidateEvidence(fixture.request);
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.code, 'NEXT_ROUND_SAME_ROUND');
  assert.deepEqual(out.blockers, ['NEXT_ROUND_SAME_ROUND']);
});
