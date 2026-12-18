import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseArguments } from './knowledge-loop-acceptance.mjs'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stepCaptureKnowledge, stepAcceptKnowledge, stepRunRound2, stepRetrievalCheck } from './lib/knowledge-loop/steps.mjs'

const ok = json => ({ status: 200, json })
const ref = { knowledgeId: 'K', revision: 1, contentDigest: 'a'.repeat(64) }
const release = { stage: 'ACTIVE', releaseId: 'V1', pointerVersion: 1, state: 'CURRENT', manifestDigest: 'c'.repeat(64) }
const row = { candidateId: 'K', revision: 1, contentDigest: ref.contentDigest, lifecycle: 'ACTIVE',
  sourceCaseId: 'C1', pluginId: 'dm-dvp', release,
  validation: { scope: 'CONTENT_CLAIMS', candidateDigest: ref.contentDigest, source: 'in-process', requestId: 'A', receiptDigest: 'b'.repeat(64), outcome: 'PASSED' } }
const context = () => ({
  options: { plugin: 'dm-dvp' }, projectId: 'P', run1Id: 'R1', caseId: 'C1', knowledgeId: 'K',
  knowledgeRevision: 1, knowledgeDigest: ref.contentDigest, workId: 'W1', workspaceId: 'WS', appId: 'ec.dvp',
  run1Snapshot: '1'.repeat(64), budget: { remainingMs: () => 5000, consumeAction() {} }, log() {},
  stepPollMs: 500, pollRequest: () => ok({ state: 'SUCCEEDED' }),
  client: { drainValidationTasks: () => ok([]), listReviewCandidates: () => ok([row]) },
})

function reviewedFixture(t, ctx, classifications = ['t2'], override = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'w5-synthetic-'))
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const key = join(dir, 'key.pem')
  writeFileSync(key, publicKey.export({ type: 'spki', format: 'pem' }))
  for (const [name, value] of Object.entries({ EC_CLINICAL_TRIAGE_PUBLIC_KEY: key, EC_CLINICAL_TRIAGE_RECEIPTS: dir })) {
    const original = process.env[name]
    process.env[name] = value
    t.after(() => { if (original === undefined) delete process.env[name]; else process.env[name] = original })
  }
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  ctx.baselineSha256 = '0'.repeat(64)
  ctx.generatedSha256 = 'a'.repeat(64)
  const bytes = JSON.stringify({ schemaVersion: 1, kind: 'dvp-round-diff', runId: ctx.run1Id,
    pages: [{ differing: 1 }], baseline: { sha256: ctx.baselineSha256 }, generated: { sha256: ctx.generatedSha256 },
    attribution: { unclassified: 1 } })
  ctx.diffManifestPath = join(dir, 'capture.json')
  writeFileSync(ctx.diffManifestPath, bytes)
  ctx.diffManifestSha256 = createHash('sha256').update(bytes).digest('hex')
  const payload = Buffer.from(JSON.stringify({ kind: 'dvp-triage/v1', projectId: ctx.projectId, runId: ctx.run1Id,
    reviewerId: 'independent-fixture', manifestSha256: ctx.diffManifestSha256, classifications, ...override }))
  writeFileSync(join(dir, ctx.diffManifestSha256 + '.json'), JSON.stringify({
    payload: payload.toString('base64'), signature: sign(null, payload, privateKey).toString('base64') }))
}

test('T2 requires a signed case-bound classification before any HTTP writes', async t => {
  for (const variant of [null, ['t1'], ['unclassified'], ['pluginDefect'], ['t2', 't2'], ['t2']]) {
    const ctx = context()
    let writes = 0
    ctx.client.openLearningCase = () => { writes++; return ok({}) }
    if (variant) reviewedFixture(t, ctx, variant, variant.length === 1 && variant[0] === 't2' ? { runId: 'previous' } : {})
    assert.equal((await stepCaptureKnowledge(ctx)).status, 'FAIL')
    assert.equal(writes, 0)
  }
})

test('F15 opens by exact event instead of a potentially incomplete pending page', async t => {
  for (const variant of ['exact', 'earlier', 'other-correction', 'closed', 'wrong-project', 'bare', 'partial', 'divergent', 'outer-divergent', 'missing-status']) {
    const ctx = context()
    reviewedFixture(t, ctx)
    let calls = 0
    ctx.client.openLearningCase = (scope, sourceEvent, hypothesisKey) => {
      assert.equal(sourceEvent.runId, 'R1')
      const record = { ...scope, caseId: 'C1', sourceEvent: { ...sourceEvent }, hypothesisKey, status: 'PENDING' }
      if (variant === 'earlier') record.sourceEvent.runId = 'R0'
      if (variant === 'other-correction') record.sourceEvent.eventId = 'OTHER'
      if (variant === 'closed') record.status = 'CONFLICT'
      if (variant === 'wrong-project') record.projectId = 'Z'
      if (variant === 'bare') return ok({ caseId: 'C1' })
      if (variant === 'partial') return ok({ case: { ...record, caseId: undefined }, caseId: 'C1' })
      if (variant === 'divergent') return ok({ case: record, caseId: 'C2' })
      if (variant === 'outer-divergent') return ok({ result: { case: record }, caseId: 'C2' })
      if (variant === 'missing-status') return { json: { case: record } }
      return ok({ result: { case: record, duplicate: true } })
    }
    ctx.client.captureSafeAbstract = (scope, input, sourceRunId) => {
      calls++
      assert.equal(input.sourceCaseId, 'C1')
      assert.equal(sourceRunId, 'R1')
      return ok({ status: 'DELIVERED', ...ref })
    }
    const result = await stepCaptureKnowledge(ctx)
    assert.equal(result.status, variant === 'exact' ? 'PASS' : 'FAIL')
    assert.equal(calls, variant === 'exact' ? 1 : 0)
  }
})

test('F16 exact receipt and release must belong to the captured candidate', async () => {
  assert.equal((await stepAcceptKnowledge(context())).status, 'PASS')
  for (const edit of [{ revision: 2 }, { contentDigest: '0'.repeat(64) }, { pluginId: 'dm-listing' },
    { sourceCaseId: 'C2' }, { release: { ...release, state: 'WITHDRAWN' } }, { release: undefined }, { release: { ...release, stage: 'SHADOW' } },
    { validation: { ...row.validation, scope: 'TOOL_REGRESSION_ONLY' } },
    { validation: { ...row.validation, candidateDigest: 'd'.repeat(64) } },
    { validation: { ...row.validation, expiresAt: '2000-01-01' } },
    { validation: { ...row.validation, recordedAt: '2999-01-01' } },
    { validation: { ...row.validation, source: 'cross-process' } },
    { validation: { ...row.validation, outcome: 'STALE' } }, { receipts: [{ revision: 2 }] }]) {
    const ctx = context()
    ctx.activatedRevision = 9
    ctx.client.listReviewCandidates = () => ok([{ ...row, ...edit }])
    assert.equal((await stepAcceptKnowledge(ctx)).status, 'FAIL')
    assert.equal(ctx.activatedRevision, undefined)
  }
})

test('G04 R2 requires a distinct work, current pointer and unchanged first snapshot', async () => {
  for (const variant of ['exact', 'stale', 'drift', 'wrong-version', 'same-work']) {
    const ctx = context()
    await stepAcceptKnowledge(ctx)
    ctx.api = { request: (method, path) => {
      if (path === '/api/works') return ok({ workId: variant === 'same-work' ? 'W1' : 'W2' })
      if (path === '/api/works/W2/runs') return ok({ runId: 'R2' })
      if (path === '/api/runs/R1') return ok({ knowledge: { snapshotDigest: variant === 'drift' ? '3'.repeat(64) : ctx.run1Snapshot } })
      assert.equal(path, '/api/runs/R2')
      return ok({ knowledge: { snapshotDigest: variant === 'stale' ? ctx.run1Snapshot : '2'.repeat(64),
        pluginId: row.pluginId, projectId: 'P', records: [ref],
        release: { ...ctx.verifiedRelease, version: variant === 'wrong-version' ? 2 : 1 } } })
    } }
    assert.equal((await stepRunRound2(ctx)).status, variant === 'exact' ? 'PASS' : 'FAIL')
  }
})

test('G04 exact retrieval alone cannot substitute for a run citation', async t => {
  const root = mkdtempSync(join(tmpdir(), 'loop-synthetic-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const scripts = join(root, 'scripts/lib/knowledge-loop')
  mkdirSync(scripts, { recursive: true })
  const reply = { ok: true, rows: [{ runId: 'R2', hits: [ref] }] }
  writeFileSync(join(scripts, 'retrieval-calls-child.mjs'), 'console.log(' + JSON.stringify(JSON.stringify(reply)) + ')')
  const ctx = { ...context(), env: { repoRoot: root }, run2Id: 'R2', run2Snapshot: '2'.repeat(64), activatedRevision: 1 }
  const fact = { ...ref, runId: 'R2', snapshotDigest: ctx.run2Snapshot }
  for (const [response, expected] of [[ok([fact]), 'PASS'], [ok([]), 'FAIL'], [{ status: 503 }, 'FAIL'],
    [ok([{ ...fact, runId: 'R1' }]), 'FAIL'], [ok([{ ...fact, revision: 2 }]), 'FAIL']]) {
    ctx.client.runCitationFacts = () => response
    assert.equal((await stepRetrievalCheck(ctx)).status, expected)
  }
})

test('operator acceptance specification is forwarded by the CLI', () => {
  assert.equal(parseArguments(['--acceptance-spec', 'fixture.json']).acceptanceSpec, 'fixture.json')
})
