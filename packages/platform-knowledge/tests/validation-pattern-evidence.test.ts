/** AXFINAL2：validate() 激活前共享同步五口核验（与 AX04A 导出同一 verifyCandidateEvidenceSync）。
 *  受信宿主按 store 实例首绑 WeakMap；真实 PK 证据摘要/撤回 + 真实 PC 六键投影/十四键权威/链接；
 *  缺失/错域/撤回/同轮/thenable/不可用/同版漂移 → 固定失败回执与事件，不激活；非模式旧记录不变；
 *  合法 ACTIVE 重验成功记 REVALIDATION_VERIFIED 不重写 ACTIVE。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validate, bindValidationPatternHost, type ValidationDeps } from '../src/validation.js';
import { candidateEvidenceDigest } from '../src/experience/candidate-pattern.js';
import { createTrustedPcExportPorts } from '../src/learning/candidate-evidence-export.js';
import type { KnowledgeContext, KnowledgeRecord, ValidationSuite } from '../src/schema.js';
import type { KnowledgeStore } from '../src/store.js';
import type { KnowledgePrincipal } from '../src/identity-scope.js';
import type { DecisionEvidence } from '../src/feedback/decision-evidence-v1.js';
import type { ExperiencePatternV1 } from '../src/experience/pattern-v1.js';

const ID = 'k-1';
const REV = 3;
const DIGEST = 'a'.repeat(64);
const PLUGIN = 'plug';
const VALIDATOR = 'val-1';
const ORG = 'org1';
const REGION = 'r1';
const TENANT = 't1';
const PROJECT = 'p1';
const SCENE = 's1';
const RUN = 'run-1';
const OBS = '2026-01-01T00:00:00.000Z';
const NEXT_OBS = '2026-02-01T00:00:00.000Z';

function decision(id: string, overrides: Record<string, unknown> = {}): DecisionEvidence {
  return {
    schemaVersion: 1,
    evidenceId: id,
    idempotencyKey: `idem-${id}`,
    runId: RUN,
    projectId: PROJECT,
    scenarioId: SCENE,
    roleId: 'clinical.qc',
    target: { objectType: 'rule', businessObjectId: ID, version: '1', revision: REV, sha256: 'b'.repeat(64) },
    knowledgeRef: { entryId: ID, revision: REV, contentDigest: DIGEST, scope: 'plugin' },
    decision: 'ADOPTED',
    reasonCode: 'R-1',
    rationale: 'CLINICAL_BODY_SECRET',
    nextRoundCheck: { plannedRoundId: 'round-2', criterionId: 'crit-1', status: 'PENDING' },
    usageEvents: [],
    correctionId: null,
    observedAt: OBS,
    sourceEventId: 'src-1',
    state: 'ACTIVE',
    ...overrides,
  } as unknown as DecisionEvidence;
}

function projection(id: string, receiptId: string, overrides: Record<string, unknown> = {}) {
  return {
    evidenceId: id,
    plannedRoundId: 'round-2',
    criterionId: 'crit-1',
    outcome: 'IMPROVED',
    receiptId,
    observedAt: NEXT_OBS,
    ...overrides,
  };
}

function authorityRecord(d: DecisionEvidence, receiptId: string, overrides: Record<string, unknown> = {}) {
  return {
    receiptId,
    evidenceId: d.evidenceId,
    projectId: PROJECT,
    orgId: ORG,
    regionId: REGION,
    target: d.target,
    knowledgeRef: d.knowledgeRef,
    runId: 'run-2',
    plannedRoundId: 'round-2',
    criterionId: 'crit-1',
    outcome: 'IMPROVED',
    observedAt: NEXT_OBS,
    source: 'src-2',
    status: 'VALID',
    ...overrides,
  };
}

function pattern(scopeOrg: string = ORG, digestOverride?: string): ExperiencePatternV1 {
  return {
    scope: { orgId: scopeOrg, regionId: REGION, projectId: PROJECT, sceneId: SCENE },
    evidenceRefs: [
      { evidenceId: 'ev-a', digest: digestOverride ?? candidateEvidenceDigest(decision('ev-a')) },
      { evidenceId: 'ev-b', digest: candidateEvidenceDigest(decision('ev-b')) },
    ],
    sourceCaseIds: [],
  } as unknown as ExperiencePatternV1;
}

function suite(onExecute?: (ctx: { retract: (id: string) => void }) => void): ValidationSuite {
  const cases = [
    { id: 'c-pos', group: 'positive', expected: { ok: true } },
    { id: 'c-neg', group: 'negative', expected: { ok: false } },
    { id: 'c-bnd', group: 'boundary', expected: { ok: true } },
  ];
  return {
    id: VALIDATOR,
    version: 1,
    knowledgeIds: [ID],
    cases,
    execute: async (_record: unknown, testCase: { expected: unknown }) => {
      if (onExecute) onExecute({ retract: (id: string) => retractedIds.add(id) });
      return JSON.parse(JSON.stringify(testCase.expected));
    },
    coverage: [{ knowledgeId: ID, candidateDigest: DIGEST, claims: ['claim-1'], evidence: [] }],
  } as unknown as ValidationSuite;
}

/** 测试期撤回集合：预取后撤回用例在套件执行期间翻转事务闸读到的当下状态。 */
const retractedIds = new Set<string>();

/** 空连接句柄：query 返回指定行（无在途重验＝空集）；对象本体保持纯 JSON。 */
function makeConn(rows: unknown[]): Record<string, unknown> {
  const conn: Record<string, unknown> = {};
  Object.defineProperty(conn, 'query', {
    value: () => Object.assign(rows.slice(), { rows: [] }),
    enumerable: false,
  });
  return conn;
}

interface HarnessOptions {
  noPattern?: boolean;
  pattern?: unknown;
  retracted?: readonly string[];
  dropPorts?: boolean;
  onExecute?: (ctx: { retract: (id: string) => void }) => void;
  state?: 'CANDIDATE' | 'ACTIVE';
  revalidation?: boolean;
  driftPattern?: boolean;
  unbound?: boolean;
  hostThrows?: boolean;
  currentRoundId?: string;
  dropProjection?: string;
  dropLink?: string;
  decisionThenable?: boolean;
}

function harness(options: HarnessOptions = {}) {
  retractedIds.clear();
  for (const id of options.retracted ?? []) retractedIds.add(id);
  const receipts: Array<{ id: string; passed: boolean }> = [];
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const states: string[] = [];
  const hostInputs: Array<{ knowledgeId: string; revision: number }> = [];
  let evidenceReads = 0;
  const patternValue = options.pattern !== undefined ? options.pattern : pattern();
  const decisions = new Map<string, DecisionEvidence>([
    ['ev-a', decision('ev-a')],
    ['ev-b', decision('ev-b')],
  ]);
  const cases = new Map<string, Record<string, unknown>>();
  const knowledge: Record<string, unknown> = {
    id: ID,
    knowledgeId: ID,
    revision: REV,
    contentDigest: DIGEST,
    scope: 'plugin',
    state: options.state ?? 'CANDIDATE',
    kind: 'insight',
    orgId: ORG,
    region: REGION,
    claims: ['claim-1'],
    preconditions: ['pre'],
    counterexamples: ['ce'],
    sources: ['src'],
    ...(options.noPattern ? {} : { pattern: patternValue }),
  };
  const projections = new Map<string, unknown>([
    ['ev-a', projection('ev-a', 'r2-a')],
    ['ev-b', projection('ev-b', 'r2-b')],
  ]);
  const links = new Map<string, unknown>([
    ['ev-a', { evidenceId: 'ev-a', receiptId: 'r1-a' }],
    ['ev-b', { evidenceId: 'ev-b', receiptId: 'r1-b' }],
  ]);
  const authorityRecords = new Map<string, unknown>([
    ['r2-a', authorityRecord(decisions.get('ev-a') as DecisionEvidence, 'r2-a')],
    ['r2-b', authorityRecord(decisions.get('ev-b') as DecisionEvidence, 'r2-b')],
  ]);
  if (options.dropProjection !== undefined) projections.delete(options.dropProjection);
  if (options.dropLink !== undefined) links.delete(options.dropLink);
  const pcSource = {
    getReceiptLinkByEvidence: (_scope: Record<string, unknown>, evidenceId: string) => links.get(evidenceId),
    nextRoundAuthority: {
      getProjectionByEvidence: (evidenceId: string) => projections.get(evidenceId),
      lookupReceipt: (receiptId: string) => authorityRecords.get(receiptId),
    },
  };
  const pc = createTrustedPcExportPorts({
    pc: pcSource,
    scope: { tenantId: TENANT, projectId: PROJECT, orgId: ORG, regionId: REGION },
  });
  const trustedScope = {
    orgId: ORG,
    region: REGION,
    trustedRegion: '',
    projectId: PROJECT,
    currentRoundId: options.currentRoundId ?? 'round-1',
  };
  const base: Record<string, unknown> = {
    transaction: (fn: () => void) => fn(),
    validation: (receiptId: string, _record: unknown, receipt: { passed: boolean }) => {
      receipts.push({ id: receiptId, passed: receipt.passed });
    },
    event: (_id: string, _rev: number, type: string, payload: Record<string, unknown>) => {
      events.push({ type, payload });
    },
    setState: (_id: string, _rev: number, state: string) => {
      states.push(state);
    },
    supersedeActive: () => {},
    learningCaseGet: (caseId: string) => cases.get(caseId),
    decisionEvidenceGet: options.dropPorts ? undefined : (evidenceId: string) => {
      evidenceReads += 1;
      if (options.decisionThenable === true) return { then: () => undefined };
      return decisions.get(evidenceId);
    },
    decisionEvidenceRetracted: options.dropPorts ? undefined : (evidenceId: string) => retractedIds.has(evidenceId),
    get: (entryId: string, revision?: number, tenant?: { orgId?: string; region?: string }) => {
      if (entryId !== ID) return undefined;
      if (tenant && (tenant.orgId !== ORG || tenant.region !== REGION)) return undefined;
      if (revision !== undefined && revision !== REV) return undefined;
      return knowledge;
    },
    getConnection: () => makeConn(options.revalidation ? [{ request_id: 'rv-1' }] : []),
    optionalSnapshot: () => undefined,
    learningCaseByKnowledgeId: () => [],
  };
  // 未知方法探针＝可调用且自带 query 的混合对象，其返回值为纯 JSON 空集。
  function probeQuery(): unknown[] {
    return probeRows();
  }
  function probeRows(): unknown[] {
    const rows = Object.assign([], { rows: [] }) as unknown[] & { query?: unknown };
    Object.defineProperty(rows, 'query', { value: probeQuery, enumerable: false });
    return rows;
  }
  const probe = Object.assign(probeRows, { query: probeQuery });
  const store = new Proxy(base, {
    get(target, prop) {
      return prop in target ? target[prop] : probe;
    },
  }) as unknown as KnowledgeStore;
  if (options.unbound !== true) {
    bindValidationPatternHost(store, {
      resolve: (input) => {
        hostInputs.push({ knowledgeId: input.knowledgeId, revision: input.revision });
        if (options.hostThrows === true) throw new Error('HOST_DOWN');
        if (input.knowledgeId !== ID || input.revision !== REV) return undefined;
        return { runId: RUN, trustedScope, pc };
      },
    });
  }
  const deps: ValidationDeps = {
    get: (_ctx: KnowledgeContext, entryId: string, rev?: number) => {
      if (entryId !== ID) return undefined;
      if (rev !== undefined && rev !== REV) return undefined;
      const state = states.length > 0 ? states[states.length - 1] : (knowledge.state as string);
      const baseRecord = { ...knowledge, state } as Record<string, unknown>;
      if (options.driftPattern === true && rev === undefined) {
        baseRecord.pattern = { ...(patternValue as Record<string, unknown>), sourceCaseIds: ['drifted-case'] };
      }
      return baseRecord as unknown as KnowledgeRecord;
    },
    suites: new Map([[`${PLUGIN}:${VALIDATOR}`, suite(options.onExecute)]]),
  };
  const context = { pluginId: PLUGIN, orgId: ORG, region: REGION } as KnowledgeContext;
  const principal = {
    actorId: 'validator-1',
    kind: 'validator',
    orgId: ORG,
    region: REGION,
  } as unknown as KnowledgePrincipal;
  return {
    run: () => validate(store, deps, context, ID, REV, VALIDATOR, principal),
    store,
    receipts,
    events,
    states,
    hostInputs,
    decisions,
    projections,
    links,
    authorityRecords,
    pcSource,
    trustedScope,
    pc,
    knowledge,
    pattern: patternValue,
    evidenceReads: () => evidenceReads,
    patternEvent: () => events.find((entry) => entry.type === 'VALIDATION_PATTERN_EVIDENCE_INVALID'),
    revalidationEvent: () => events.find((entry) => entry.type === 'REVALIDATION_VERIFIED'),
  };
}

test('AXFINAL2 success: real evidence holds at transaction time, activates with passed receipt', async () => {
  const h = harness();
  const out = await h.run();
  assert.equal(out.state, 'ACTIVE');
  assert.deepEqual(h.states, ['ACTIVE']);
  const receipt = h.receipts[h.receipts.length - 1];
  assert.ok(receipt, 'expected a stored receipt');
  assert.equal(receipt.passed, true);
  assert.equal(h.patternEvent(), undefined);
  assert.equal(h.evidenceReads(), 4);
  assert.deepEqual(h.hostInputs, [{ knowledgeId: ID, revision: REV }]);
});

test('AXFINAL2 retracted after prefetch: no success, failure receipt + event, stays CANDIDATE', async () => {
  const h = harness({ onExecute: ({ retract }) => retract('ev-a') });
  const out = await h.run();
  assert.equal(out.state, 'CANDIDATE');
  assert.deepEqual(h.states, []);
  assert.ok(h.receipts.length >= 1, 'expected a failure receipt to remain');
  assert.ok(h.receipts.every((entry) => entry.passed === false));
  const gateEvent = h.patternEvent();
  assert.ok(gateEvent, 'expected VALIDATION_PATTERN_EVIDENCE_INVALID event');
  assert.equal(gateEvent.payload.reason, 'CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED');
  assert.equal(gateEvent.payload.receiptId, h.receipts[h.receipts.length - 1].id);
  assert.ok(!JSON.stringify(h.events).includes('CLINICAL_BODY_SECRET'));
});

test('AXFINAL2 wrong tenant domain: scope mismatch sentinel, stays CANDIDATE', async () => {
  const h = harness({ pattern: pattern('org-other') });
  const out = await h.run();
  assert.equal(out.state, 'CANDIDATE');
  assert.deepEqual(h.states, []);
  const gateEvent = h.patternEvent();
  assert.ok(gateEvent, 'expected gate rejection event');
  assert.equal(gateEvent.payload.reason, 'DOMAIN_MISMATCH');
});

test('AXFINAL2 digest drift: evidence digest no longer matches, stays CANDIDATE', async () => {
  const h = harness({ pattern: pattern(ORG, '0'.repeat(64)) });
  const out = await h.run();
  assert.equal(out.state, 'CANDIDATE');
  const gateEvent = h.patternEvent();
  assert.ok(gateEvent, 'expected gate rejection event');
  assert.equal(gateEvent.payload.reason, 'CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED');
});

test('AXFINAL2 missing PK ports: shared core fails closed, stays CANDIDATE', async () => {
  const h = harness({ dropPorts: true });
  const out = await h.run();
  assert.equal(out.state, 'CANDIDATE');
  assert.deepEqual(h.states, []);
  const gateEvent = h.patternEvent();
  assert.ok(gateEvent, 'expected gate rejection event');
  assert.equal(gateEvent.payload.reason, 'TRUSTED_PORT_ERROR');
});

test('AXFINAL2 switch-off projection hides pattern but does not bypass the gate', async () => {
  // EXPERIENCE_PATTERN_V1 默认关（candidate-pattern.ts:5）：投影隐藏态下闸仍按持久原件拦截撤回证据。
  const h = harness({ retracted: ['ev-b'] });
  const out = await h.run();
  assert.equal(out.state, 'CANDIDATE');
  const gateEvent = h.patternEvent();
  assert.ok(gateEvent, 'expected gate rejection event despite hidden projection');
  assert.equal(gateEvent.payload.reason, 'CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED');
});

test('AXFINAL2 legacy record without pattern: unchanged semantics, no gate dependency', async () => {
  const h = harness({ noPattern: true, dropPorts: true, unbound: true });
  const out = await h.run();
  assert.equal(out.state, 'ACTIVE');
  assert.deepEqual(h.states, ['ACTIVE']);
  assert.equal(h.patternEvent(), undefined);
  assert.equal(h.evidenceReads(), 0);
  assert.deepEqual(h.hostInputs, []);
});

test('AXFINAL2 trusted host: unbound or throwing host rejects pattern with fixed failure', async () => {
  const unbound = harness({ unbound: true });
  const outUnbound = await unbound.run();
  assert.equal(outUnbound.state, 'CANDIDATE');
  assert.equal(unbound.patternEvent()?.payload.reason, 'TRUSTED_PORT_ERROR');
  assert.ok(unbound.receipts.every((entry) => entry.passed === false));
  const throwing = harness({ hostThrows: true });
  const outThrowing = await throwing.run();
  assert.equal(outThrowing.state, 'CANDIDATE');
  assert.equal(throwing.patternEvent()?.payload.reason, 'TRUSTED_PORT_ERROR');
});

test('AXFINAL2 trusted host: first bind per store instance, rebind rejected', () => {
  const h = harness();
  assert.throws(() => bindValidationPatternHost(h.store, {
    resolve: () => ({ runId: RUN, trustedScope: h.trustedScope, pc: h.pc }),
  }), /KNOWLEDGE_PATTERN_HOST_REBIND/);
});

test('AXFINAL2 PC ports: missing projection/link, thenable and same round reject with fixed codes', async () => {
  const noProjection = harness({ dropProjection: 'ev-a' });
  assert.equal((await noProjection.run()).state, 'CANDIDATE');
  assert.equal(noProjection.patternEvent()?.payload.reason, 'NEXT_ROUND_RECEIPT_MISSING');
  const noLink = harness({ dropLink: 'ev-b' });
  assert.equal((await noLink.run()).state, 'CANDIDATE');
  assert.equal(noLink.patternEvent()?.payload.reason, 'ACCEPTANCE_RECEIPT_BINDING_MISSING');
  const thenable = harness({ decisionThenable: true });
  assert.equal((await thenable.run()).state, 'CANDIDATE');
  assert.equal(thenable.patternEvent()?.payload.reason, 'TRUSTED_PORT_ERROR');
  const sameRound = harness({ currentRoundId: 'round-2' });
  assert.equal((await sameRound.run()).state, 'CANDIDATE');
  assert.equal(sameRound.patternEvent()?.payload.reason, 'NEXT_ROUND_SAME_ROUND');
  for (const h of [noProjection, noLink, thenable, sameRound]) {
    assert.deepEqual(h.states, []);
    assert.ok(h.receipts.every((entry) => entry.passed === false));
  }
});

test('AXFINAL2 same-version pattern drift: latest persisted pattern differs, no activation', async () => {
  const h = harness({ driftPattern: true });
  const out = await h.run();
  assert.equal(out.state, 'CANDIDATE');
  assert.deepEqual(h.states, []);
  assert.equal(h.patternEvent()?.payload.reason, 'CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED');
  assert.ok(h.receipts.every((entry) => entry.passed === false));
});

test('AXFINAL2 ACTIVE revalidation success: REVALIDATION_VERIFIED, ACTIVE not rewritten', async () => {
  const h = harness({ state: 'ACTIVE', revalidation: true });
  const out = await h.run();
  assert.equal(out.state, 'ACTIVE');
  assert.deepEqual(h.states, []);
  assert.equal(h.patternEvent(), undefined);
  const receipt = h.receipts[h.receipts.length - 1];
  assert.ok(receipt);
  assert.equal(receipt.passed, true);
  const revalidation = h.revalidationEvent();
  assert.ok(revalidation, 'expected REVALIDATION_VERIFIED event');
  assert.equal(revalidation.payload.revalidationRequestId, 'rv-1');
});

test('AXFINAL2 ACTIVE revalidation failure: retracted evidence blocks, no REVALIDATION_VERIFIED', async () => {
  const h = harness({ state: 'ACTIVE', revalidation: true, retracted: ['ev-a'] });
  const out = await h.run();
  assert.equal(out.state, 'ACTIVE');
  assert.deepEqual(h.states, []);
  assert.equal(h.revalidationEvent(), undefined);
  assert.equal(h.patternEvent()?.payload.reason, 'CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED');
  assert.ok(h.receipts.every((entry) => entry.passed === false));
});
