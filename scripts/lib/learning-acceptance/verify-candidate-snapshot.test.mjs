/** AX03A：gateEndorseActivation 权威模式接入真实候选证据快照（node:test，全内存假源，不触 PG）。
 *
 *  真实调用链：gate 既有 client.readKnowledge 一次读取权威候选内容 → 以该内容（非 spec/自报）
 *  构造候选描述 → 动态 import withCandidateEvidenceSnapshot 预取受信五口 → 回调内同步调用
 *  verifyAcceptanceEvidence（真实摘要由 Node 24 registerHooks 精确映射真实 TS 原件，动态加载后注销）。
 *  覆盖：正例三口真实绑定且只读候选一次；非权威模式不读候选；错域、撤回、端口缺口、伪造摘要拒绝。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const VERIFY_EVIDENCE_URL = new URL('./verify-evidence.mjs', import.meta.url).href;
const BINDER_URL = new URL('./evidence-binder.mjs', import.meta.url).href;
const PATTERN_PUBLIC_LIB_URL = new URL('../../../packages/platform-knowledge/lib/experience/pattern-public.js', import.meta.url).href;
const WITHDRAWAL_PUBLIC_LIB_URL = new URL('../../../packages/platform-knowledge/lib/feedback/withdrawal-public.js', import.meta.url).href;
const SRC_ROOT_URL = new URL('../../../packages/platform-knowledge/src/', import.meta.url).href;
const PATTERN_PUBLIC_SRC_URL = new URL('experience/pattern-public.ts', SRC_ROOT_URL).href;
const PATTERN_V1_SRC_URL = new URL('experience/pattern-v1.ts', SRC_ROOT_URL).href;
const CANDIDATE_PATTERN_SRC_URL = new URL('experience/candidate-pattern.ts', SRC_ROOT_URL).href;
const DECISION_EVIDENCE_V1_SRC_URL = new URL('feedback/decision-evidence-v1.ts', SRC_ROOT_URL).href;
const NEXT_ROUND_AUTHORITY_SRC_URL = new URL('feedback/next-round-authority.ts', SRC_ROOT_URL).href;
const WITHDRAWAL_PUBLIC_SRC_URL = new URL('feedback/withdrawal-public.ts', SRC_ROOT_URL).href;
const WITHDRAWAL_AUDIT_SRC_URL = new URL('feedback/withdrawal-audit.ts', SRC_ROOT_URL).href;
/** 精确父+精确说明符→真实 TS 原件（逐条列出，不泛化目录匹配；缺项由 nextResolve 显式报具体路径）。 */
const TS_IMPORT_MAP = new Map([
  [`${BINDER_URL}\n${PATTERN_PUBLIC_LIB_URL}`, PATTERN_PUBLIC_SRC_URL],
  [`${VERIFY_EVIDENCE_URL}\n${PATTERN_PUBLIC_LIB_URL}`, PATTERN_PUBLIC_SRC_URL],
  [`${VERIFY_EVIDENCE_URL}\n${WITHDRAWAL_PUBLIC_LIB_URL}`, WITHDRAWAL_PUBLIC_SRC_URL],
  [`${PATTERN_PUBLIC_SRC_URL}\n./pattern-v1.js`, PATTERN_V1_SRC_URL],
  [`${PATTERN_PUBLIC_SRC_URL}\n./candidate-pattern.js`, CANDIDATE_PATTERN_SRC_URL],
  [`${PATTERN_V1_SRC_URL}\n../feedback/decision-evidence-v1.js`, DECISION_EVIDENCE_V1_SRC_URL],
  [`${DECISION_EVIDENCE_V1_SRC_URL}\n./next-round-authority.js`, NEXT_ROUND_AUTHORITY_SRC_URL],
  [`${CANDIDATE_PATTERN_SRC_URL}\n./pattern-v1.js`, PATTERN_V1_SRC_URL],
  [`${WITHDRAWAL_PUBLIC_SRC_URL}\n./withdrawal-audit.js`, WITHDRAWAL_AUDIT_SRC_URL],
]);

let modules = null;

/** 仅测试进程内：动态加载真实模块，加载后立即注销解析钩子，不构建、不写 lib、不影响生产。 */
async function loadModules() {
  if (modules !== null) return modules;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const mapped = TS_IMPORT_MAP.get(`${context.parentURL}\n${specifier}`);
      if (mapped !== undefined) return { url: mapped, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  try {
    const verify = await import(VERIFY_EVIDENCE_URL);
    const binder = await import(BINDER_URL);
    modules = { verify, binder };
    return modules;
  } finally {
    hooks.deregister();
  }
}

const CANDIDATE = { knowledgeId: 'k-1', revision: 3 };
const KNOWLEDGE_REF = { entryId: 'k-1', revision: 3, contentDigest: 'b'.repeat(64), scope: 'project' };
const TARGET = { objectType: 'artifact', businessObjectId: 'k-1', version: '1.0.0', revision: 2, sha256: 'a'.repeat(64) };

function makeRecord(evidenceId) {
  return {
    schemaVersion: 'decision-evidence/v1',
    evidenceId,
    idempotencyKey: `idem-${evidenceId}`,
    runId: 'run-R1',
    projectId: 'proj-1',
    scenarioId: 'scene-1',
    roleId: 'clinical.qc',
    target: { ...TARGET },
    knowledgeRef: { ...KNOWLEDGE_REF },
    decision: 'ADOPTED',
    reasonCode: 'APPLICABLE',
    rationale: 'ok',
    nextRoundCheck: { plannedRoundId: 'round-2', criterionId: 'crit-1', status: 'PENDING' },
    usageEvents: [{ kind: 'RETRIEVED', eventId: `u-${evidenceId}`, runId: 'run-R1' }],
    observedAt: '2026-01-01T00:00:00Z',
    sourceEventId: `src-${evidenceId}`,
    state: 'ACTIVE',
  };
}

function makeReceipt(evidenceId, receiptId) {
  return {
    evidenceId,
    plannedRoundId: 'round-2',
    criterionId: 'crit-1',
    outcome: 'IMPROVED',
    receiptId,
    observedAt: '2026-01-02T00:00:00Z',
  };
}

function makePattern(binder, records, over = {}) {
  return {
    schemaVersion: 'experience-pattern/v1',
    patternId: 'pat-1',
    revision: 1,
    sourceCaseIds: ['case-1'],
    scope: { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', shared: false, sceneId: 'scene-1', roleScope: ['clinical.qc'] },
    riskLevel: 'LOW',
    condition: { edc: 'rave' },
    why: 'why text',
    how: 'how text',
    counterexamples: ['counterexample'],
    invalidWhen: ['invalid condition'],
    validFrom: '2026-01-01T00:00:00Z',
    expiresAt: '2027-01-01T00:00:00Z',
    evidenceRefs: ['ev-1', 'ev-2'].map((id) => ({ evidenceId: id, digest: binder.candidateEvidenceDigest(records.get(id)) })),
    conflictsWith: [],
    correctionMapping: { field: 'field', to: 'value', from: 'old', reasonCode: 'APPLICABLE', evidenceRef: 'ev-1' },
    validationStrategy: 'validate',
    limitations: ['limit'],
    syntheticCases: [{ input: 'input', expected: 'expected' }],
    status: 'CANDIDATE',
    ...over,
  };
}

function makeContent(pattern, over = {}) {
  return {
    knowledgeId: 'k-1',
    revision: 3,
    contentDigest: 'b'.repeat(64),
    pattern,
    claims: ['claim-1'],
    ...over,
  };
}

function makeClient(content) {
  const calls = [];
  return {
    calls,
    client: {
      readKnowledge: async (input) => {
        calls.push(input);
        return { status: 200, json: { ok: true, result: content } };
      },
    },
  };
}

function makePort({ records, knowledge, retracted = new Set(), receipts, links }) {
  const calls = { get: [], retracted: [], receipts: [], link: [], knowledge: [] };
  const port = {
    decisionEvidenceGet: (id) => { calls.get.push(id); return records.get(id); },
    decisionEvidenceRetracted: (id) => { calls.retracted.push(id); return retracted.has(id); },
    nextRoundReceiptsFor: (id) => { calls.receipts.push(id); return receipts.get(id); },
    knowledgeRevisionGet: (id) => { calls.knowledge.push(id); return knowledge.get(id); },
    evidenceReceiptLinkGet: (id) => { calls.link.push(id); return links.get(id); },
  };
  return { port, calls };
}

function makeFetch({ knowledgeId = 'k-1', runId = 'run-R1' } = {}) {
  const calls = [];
  const body = { ok: true, result: { knowledgeId, runId, revokedHistory: [], activePatterns: [] } };
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return { status: 200, ok: true, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const env = { DSH_KNOWLEDGE_BASE: 'https://knowledge.test', DSH_KNOWLEDGE_OPERATOR_TOKEN: 'tok-test' };
  return { fetchImpl, env, calls };
}

const RECEIPT = {
  schemaVersion: 'final-receipt/v1',
  state: 'ACTIVE',
  terminalState: 'COMPLETE',
  receiptType: 'final',
  receiptId: 'rcpt-r1',
  eligibility: { state: 'ELIGIBLE' },
  artifact: { sha256: 'a'.repeat(64) },
  parentReceiptId: 'parent-1',
  identity: { revision: 2, artifactId: 'art-1' },
  revision: 2,
};

function makeFormalInput(over = {}) {
  return {
    mode: 'authoritative',
    receipt: RECEIPT,
    receiptId: 'rcpt-r1',
    registeredReceiptId: 'rcpt-r1',
    auditedRevision: 2,
    auditedSha256: 'a'.repeat(64),
    sha256: 'a'.repeat(64),
    parentReceiptId: 'parent-1',
    serialRevision: 2,
    verifiedArtifact: { revision: 2, artifactId: 'art-1', sha256: 'a'.repeat(64) },
    currentRoundId: 'round-3',
    expectedDigestSource: 'test',
    ...over,
  };
}

function makeReviewRun(over = {}) {
  return { runId: 'run-R1', workId: 'work-1', roleId: 'clinical.qc', state: 'SUCCEEDED', ...over };
}

async function runGate(over = {}) {
  const { verify, binder } = await loadModules();
  const records = over.records ?? new Map([['ev-1', makeRecord('ev-1')], ['ev-2', makeRecord('ev-2')]]);
  const pattern = over.pattern ?? makePattern(binder, records, over.patternOver);
  const content = over.content ?? makeContent(pattern, over.contentOver);
  const { client, calls: readCalls } = makeClient(content);
  const { port, calls: portCalls } = makePort({
    records,
    knowledge: over.knowledge ?? new Map([['k-1', { revision: 3, contentDigest: 'b'.repeat(64), scope: 'project' }]]),
    retracted: over.retracted ?? new Set(),
    receipts: over.receipts ?? new Map([['ev-1', [makeReceipt('ev-1', 'rcpt-2')]], ['ev-2', [makeReceipt('ev-2', 'rcpt-3')]]]),
    links: over.links ?? new Map([
      ['ev-1', { evidenceId: 'ev-1', receiptId: 'rcpt-r1' }],
      ['ev-2', { evidenceId: 'ev-2', receiptId: 'rcpt-r1' }],
    ]),
  });
  const { fetchImpl, env } = makeFetch();
  const result = await verify.gateEndorseActivation({
    client,
    endorse: [CANDIDATE],
    pluginId: 'dm-edc',
    formalInput: over.formalInput ?? makeFormalInput(),
    reviewRun: over.reviewRun ?? makeReviewRun(),
    fetchImpl,
    trustedEvidencePort: over.omitPort ? null : (over.port ?? port),
    env: over.env ?? env,
  });
  return { result, readCalls, portCalls };
}

test('正例：gate 一次读取权威候选，快照真实五口绑定且回调内同步通过', async () => {
  const { result, readCalls, portCalls } = await runGate();
  assert.deepEqual(result.rejected, []);
  assert.deepEqual(result.verified, [CANDIDATE]);
  assert.equal(readCalls.length, 1);
  assert.deepEqual(portCalls.get, ['ev-1', 'ev-2']);
  assert.deepEqual(portCalls.retracted, ['ev-1', 'ev-2']);
  assert.deepEqual(portCalls.receipts, ['ev-1', 'ev-2']);
  assert.deepEqual(portCalls.link, ['ev-1', 'ev-2']);
  assert.deepEqual(portCalls.knowledge, ['k-1']);
});

test('非权威模式不变：不读候选、不进入快照，直接按原门拒绝', async () => {
  const { result, readCalls, portCalls } = await runGate({ formalInput: { mode: 'diagnostic' } });
  assert.deepEqual(result.verified, []);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, 'ACCEPTANCE_FORMAL_INPUT_MISSING');
  assert.equal(readCalls.length, 0);
  assert.equal(portCalls.get.length, 0);
});

test('错域拒绝：pattern 项目域与记录不符由快照绑定层拒', async () => {
  const { verify, binder } = await loadModules();
  const records = new Map([['ev-1', makeRecord('ev-1')], ['ev-2', makeRecord('ev-2')]]);
  const pattern = makePattern(binder, records, {
    scope: { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-2', shared: false, sceneId: 'scene-1', roleScope: ['clinical.qc'] },
  });
  const { result, readCalls } = await runGate({ pattern });
  assert.deepEqual(result.verified, []);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, 'CANDIDATE_SNAPSHOT_RECORD_DOMAIN_MISMATCH');
  assert.equal(readCalls.length, 1);
});

test('失效拒绝：撤回证据由真实 binder 拒，不进入激活', async () => {
  const { result } = await runGate({ retracted: new Set(['ev-1']) });
  assert.deepEqual(result.verified, []);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, 'DECISION_EVIDENCE_RETRACTED');
  assert.ok(result.rejected[0].blockers.includes('DECISION_EVIDENCE_RETRACTED'));
});

test('端口缺口拒绝：受信端口缺失即快照 fail-closed，不降级绕过', async () => {
  const { verify, binder } = await loadModules();
  const records = new Map([['ev-1', makeRecord('ev-1')], ['ev-2', makeRecord('ev-2')]]);
  const pattern = makePattern(binder, records);
  const content = makeContent(pattern);
  const { client } = makeClient(content);
  const { fetchImpl, env } = makeFetch();
  const { port } = makePort({
    records,
    knowledge: new Map([['k-1', { revision: 3, contentDigest: 'b'.repeat(64), scope: 'project' }]]),
    receipts: new Map([['ev-1', [makeReceipt('ev-1', 'rcpt-2')]], ['ev-2', [makeReceipt('ev-2', 'rcpt-3')]]]),
    links: new Map([
      ['ev-1', { evidenceId: 'ev-1', receiptId: 'rcpt-r1' }],
      ['ev-2', { evidenceId: 'ev-2', receiptId: 'rcpt-r1' }],
    ]),
  });
  const broken = { ...port, knowledgeRevisionGet: undefined };
  const result = await verify.gateEndorseActivation({
    client,
    endorse: [CANDIDATE],
    pluginId: 'dm-edc',
    formalInput: makeFormalInput(),
    reviewRun: makeReviewRun(),
    fetchImpl,
    trustedEvidencePort: broken,
    env,
  });
  assert.deepEqual(result.verified, []);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, 'CANDIDATE_SNAPSHOT_PORT_UNAVAILABLE');
});

test('伪造摘要拒绝：假摘要不通过真实摘要链，不进入激活', async () => {
  const { verify, binder } = await loadModules();
  const records = new Map([['ev-1', makeRecord('ev-1')], ['ev-2', makeRecord('ev-2')]]);
  const pattern = makePattern(binder, records, {
    evidenceRefs: [{ evidenceId: 'ev-1', digest: 'c'.repeat(64) }, { evidenceId: 'ev-2', digest: 'd'.repeat(64) }],
  });
  const { result } = await runGate({ pattern });
  assert.deepEqual(result.verified, []);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, 'ACCEPTANCE_EVIDENCE_MISMATCH');
  assert.ok(result.rejected[0].blockers.includes('ACCEPTANCE_EVIDENCE_MISMATCH'));
});
