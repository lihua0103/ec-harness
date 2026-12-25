/** AXROUND2：轮次身份边界（node:test，全内存假源，不触 PG）。
 *  真实 evidence-binder：缺/空/首尾空白 currentRoundId 明确拒绝（不 trim 改写）；同轮仍拒、合法异轮通过；
 *  plannedRoundId 带空白同样不得通过。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const BINDER_URL = new URL('./evidence-binder.mjs', import.meta.url).href;
const PATTERN_PUBLIC_LIB_URL = new URL('../../../packages/platform-knowledge/lib/experience/pattern-public.js', import.meta.url).href;
const SRC_ROOT_URL = new URL('../../../packages/platform-knowledge/src/', import.meta.url).href;
const PATTERN_PUBLIC_SRC_URL = new URL('experience/pattern-public.ts', SRC_ROOT_URL).href;
const PATTERN_V1_SRC_URL = new URL('experience/pattern-v1.ts', SRC_ROOT_URL).href;
const CANDIDATE_PATTERN_SRC_URL = new URL('experience/candidate-pattern.ts', SRC_ROOT_URL).href;
const DECISION_EVIDENCE_V1_SRC_URL = new URL('feedback/decision-evidence-v1.ts', SRC_ROOT_URL).href;
const NEXT_ROUND_AUTHORITY_SRC_URL = new URL('feedback/next-round-authority.ts', SRC_ROOT_URL).href;
const TS_IMPORT_MAP = new Map([
  [PATTERN_PUBLIC_SRC_URL + '\n./pattern-v1.js', PATTERN_V1_SRC_URL],
  [PATTERN_PUBLIC_SRC_URL + '\n./candidate-pattern.js', CANDIDATE_PATTERN_SRC_URL],
  [PATTERN_V1_SRC_URL + '\n../feedback/decision-evidence-v1.js', DECISION_EVIDENCE_V1_SRC_URL],
  [DECISION_EVIDENCE_V1_SRC_URL + '\n./next-round-authority.js', NEXT_ROUND_AUTHORITY_SRC_URL],
  [CANDIDATE_PATTERN_SRC_URL + '\n./pattern-v1.js', PATTERN_V1_SRC_URL],
]);

let realBinder = null;
async function getRealBinder() {
  if (realBinder !== null) return realBinder;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === PATTERN_PUBLIC_LIB_URL && context.parentURL === BINDER_URL) {
        return { url: PATTERN_PUBLIC_SRC_URL, shortCircuit: true };
      }
      const mapped = TS_IMPORT_MAP.get(context.parentURL + '\n' + specifier);
      if (mapped !== undefined) return { url: mapped, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  try {
    realBinder = await import(BINDER_URL);
    return realBinder;
  } finally {
    hooks.deregister();
  }
}

const TARGET = { objectType: 'artifact', businessObjectId: 'k-1', version: '1.0.0', revision: 2, sha256: 'a'.repeat(64) };
const KNOWLEDGE_REF = { entryId: 'k-1', revision: 3, contentDigest: 'b'.repeat(64), scope: 'project' };
const DEFAULT_PLANNED_ROUND = 'round-2';

function makeRecord(evidenceId, over = {}) {
  return {
    schemaVersion: 'decision-evidence/v1',
    evidenceId,
    idempotencyKey: 'idem-' + evidenceId,
    runId: 'run-R1',
    projectId: 'proj-1',
    scenarioId: 'scene-1',
    roleId: 'role-1',
    target: { ...TARGET },
    knowledgeRef: { ...KNOWLEDGE_REF },
    decision: 'ADOPTED',
    reasonCode: 'APPLICABLE',
    rationale: 'ok',
    nextRoundCheck: { plannedRoundId: DEFAULT_PLANNED_ROUND, criterionId: 'crit-1', status: 'PENDING' },
    usageEvents: [{ kind: 'RETRIEVED', eventId: 'u-' + evidenceId, runId: 'run-R1' }],
    observedAt: '2026-01-01T00:00:00Z',
    sourceEventId: 'src-' + evidenceId,
    state: 'ACTIVE',
    ...over,
  };
}

function makeReceipt(evidenceId, receiptId, over = {}) {
  return {
    evidenceId,
    plannedRoundId: DEFAULT_PLANNED_ROUND,
    criterionId: 'crit-1',
    outcome: 'IMPROVED',
    receiptId,
    observedAt: '2026-01-02T00:00:00Z',
    ...over,
  };
}

function makePort(over = {}) {
  const records = over.records ?? new Map([['ev-1', makeRecord('ev-1')], ['ev-2', makeRecord('ev-2')]]);
  const knowledge = over.knowledge ?? new Map([['k-1', { revision: 3, contentDigest: 'b'.repeat(64), scope: 'project' }]]);
  const receipts = over.receipts ?? new Map([
    ['ev-1', [makeReceipt('ev-1', 'rcpt-2')]],
    ['ev-2', [makeReceipt('ev-2', 'rcpt-3')]],
  ]);
  const links = over.links ?? new Map([
    ['ev-1', { evidenceId: 'ev-1', receiptId: 'rcpt-r1' }],
    ['ev-2', { evidenceId: 'ev-2', receiptId: 'rcpt-r1' }],
  ]);
  return {
    decisionEvidenceGet: (id) => records.get(id),
    decisionEvidenceRetracted: () => false,
    nextRoundReceiptsFor: (id) => receipts.get(id),
    knowledgeRevisionGet: (id) => knowledge.get(id),
    evidenceReceiptLinkGet: (id) => links.get(id),
  };
}

async function runBinder(over = {}) {
  const binder = await getRealBinder();
  const records = over.records ?? new Map([['ev-1', makeRecord('ev-1')], ['ev-2', makeRecord('ev-2')]]);
  const pattern = {
    evidenceRefs: ['ev-1', 'ev-2'].map((id) => ({
      evidenceId: id,
      digest: binder.candidateEvidenceDigest(records.get(id)),
    })),
    scope: { projectId: 'proj-1', sceneId: 'scene-1' },
  };
  const args = {
    pattern,
    trustedPort: makePort(over),
    candidateKnowledgeId: 'k-1',
    candidateRevision: 3,
    reviewRunId: 'run-R1',
    receiptId: 'rcpt-r1',
    registeredReceiptId: 'rcpt-r1',
  };
  if (!over.omitRound) args.currentRoundId = over.currentRoundId;
  return binder.bindTrustedPatternEvidence(args);
}

test('合法异轮通过：currentRoundId 与次轮 plannedRoundId 不同', async () => {
  const value = await runBinder({ currentRoundId: 'round-3' });
  assert.equal(value.ok, true);
  assert.deepEqual(value.blockers, []);
  assert.equal(value.boundRefs.size, 2);
});

test('原同轮仍拒：currentRoundId 等于次轮 plannedRoundId', async () => {
  const value = await runBinder({ currentRoundId: 'round-2' });
  assert.equal(value.ok, false);
  assert.ok(value.blockers.includes('NEXT_ROUND_SAME_ROUND'));
});

test('缺省/空/纯空白 currentRoundId 明确拒', async () => {
  for (const over of [{ omitRound: true }, { currentRoundId: undefined }, { currentRoundId: null }, { currentRoundId: '' }, { currentRoundId: '   ' }]) {
    const value = await runBinder(over);
    assert.equal(value.ok, false);
    assert.ok(value.blockers.includes('NEXT_ROUND_ROUND_SOURCE_MISSING'));
  }
});

test('首尾空白 currentRoundId 明确拒不 trim 改写（同轮/异轮均拒）', async () => {
  for (const currentRoundId of [' round-2 ', ' round-3 ', String.fromCharCode(9) + 'round-2', 'round-2' + String.fromCharCode(10)]) {
    const value = await runBinder({ currentRoundId });
    assert.equal(value.ok, false);
    assert.ok(value.blockers.includes('NEXT_ROUND_ROUND_SOURCE_MISSING'));
    assert.equal(value.blockers.includes('NEXT_ROUND_SAME_ROUND'), false);
  }
});

test('plannedRoundId 带空白同样不得通过', async () => {
  const receiptPadded = await runBinder({
    currentRoundId: 'round-3',
    receipts: new Map([
      ['ev-1', [makeReceipt('ev-1', 'rcpt-2', { plannedRoundId: ' round-2 ' })]],
      ['ev-2', [makeReceipt('ev-2', 'rcpt-3')]],
    ]),
  });
  assert.equal(receiptPadded.ok, false);
  assert.ok(receiptPadded.blockers.includes('NEXT_ROUND_RECEIPT_MISMATCH'));

  const recordPadded = await runBinder({
    currentRoundId: 'round-3',
    records: new Map([
      ['ev-1', makeRecord('ev-1', { nextRoundCheck: { plannedRoundId: ' round-2 ', criterionId: 'crit-1', status: 'PENDING' } })],
      ['ev-2', makeRecord('ev-2')],
    ]),
  });
  assert.equal(recordPadded.ok, false);
  assert.ok(recordPadded.blockers.includes('NEXT_ROUND_CHECK_MISSING'));
});
