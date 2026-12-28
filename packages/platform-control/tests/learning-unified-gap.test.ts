/** M2/D03：捕获 outbox 的唯一投递目标＝统一知识库（旧学习个案 sink 已删除）。
 *  - 终态事件：读取统一闭合事实，把零命中/无适用登记为缺口（只建缺口，不生成规则）。
 *  - 纠正/QC/评审/决定信号：以 eventId 幂等登记到统一待学习队列（只带标识/枚举/摘要，不带自由文本）。
 *  - 统一通道失败按既有退避重试、不吞事件；未装配统一访问时泵如实零投递。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createKnowledgeCapture, type KnowledgeCaptureDeps } from '../src/learning/knowledge-capture.js';
import { correctionEvidence } from '../src/learning/correction-evidence.js';
import { LocalOperatorPolicy } from '../src/policy.js';
import type { KnowledgeCaptureEvent } from '../src/service.js';
import type { RunRecord } from '../src/store.js';

const tenantKnowledge = { pluginId: 'kn-p', projectId: 'P1', orgId: 'ORG', region: 'CN' };
const FILE = {
  name: 'rules.xlsx', digest: 'd'.repeat(64), createdAt: '2026-12-17',
  sealedAt: '2026-12-17', sealedPath: 'sealed/rules.xlsx',
};

function terminalRun(): RunRecord {
  return {
    runId: 'run-unified-gap', workId: 'work-1', inputDigest: '1'.repeat(64),
    knowledge: tenantKnowledge, snapshot: { state: 'FAILED' },
  } as unknown as RunRecord;
}

interface GapCall { runId?: string; decisionPointId?: string; eventId?: string; trigger: string; categories?: string[]; payloadDigest?: string }

function fixture(access: Record<string, unknown> | undefined, run: RunRecord = terminalRun()) {
  const queue: Array<{ messageId: string; claimToken: string; attempts: number; eventId: string; kind: string; payload: KnowledgeCaptureEvent }> = [];
  const capture = createKnowledgeCapture({
    store: {
      transaction: <T>(action: () => T) => action(),
      runGet: () => run,
      artifacts: () => [FILE],
      knowledgeOutboxEnqueue: (_kind: string, _eventId: string, payload: KnowledgeCaptureEvent) => {
        queue.push({ messageId: 'msg-1', claimToken: 'claim-1', attempts: 0, eventId: payload.eventId, kind: payload.kind, payload });
      },
      knowledgeOutboxClaim: () => queue.map((message) => ({ ...message })),
      knowledgeOutboxComplete: () => true,
      knowledgeOutboxRetry: () => true,
      knowledgeOutboxDeadLetter: () => false,
    },
    runs: { get: () => run },
    policy: () => new LocalOperatorPolicy({ allowedProjects: ['P1'] }),
    isClosed: () => false,
    knowledgeAccess: () => access as never,
    knowledgeScope: () => ({ mode: 'local' }),
    membershipChannel: () => undefined,
    toKnowledgePrincipal: () => { throw new Error('unused'); },
    auditWithRedaction: () => undefined,
    authorizeCorrection: () => undefined,
    runProjectId: () => 'P1',
  } as unknown as KnowledgeCaptureDeps);
  return { capture, run };
}

const closure = (runId: string) => ({
  runId, releaseVersion: 1,
  decisions: [
    { decisionPointId: 'dp-zero', retrievalRequirement: 'REQUIRED' as const, hasRetrievalRecord: true, zeroHit: true, noApplicable: false, degraded: false },
    { decisionPointId: 'dp-none', retrievalRequirement: 'REQUIRED' as const, hasRetrievalRecord: true, zeroHit: false, noApplicable: true, degraded: false },
    { decisionPointId: 'dp-ok', retrievalRequirement: 'REQUIRED' as const, hasRetrievalRecord: true, zeroHit: false, noApplicable: false, degraded: false },
  ],
});

test('M2/D03 捕获泵终态交付后把零命中/无适用事实登记为统一库缺口', async () => {
  const gaps: GapCall[] = [];
  const closureCalls: string[] = [];
  const access = {
    unifiedClosure: async (runId: string) => { closureCalls.push(runId); return closure(runId); },
    unifiedReportGap: async (input: GapCall) => { gaps.push(input); return { gapId: 'gap-1', duplicate: false }; },
  };
  const { capture, run } = fixture(access);
  capture.captureKnowledge(run);
  const drained = await capture.drainKnowledgeCaptureOutbox();
  assert.equal(drained.done, 1);
  assert.deepEqual(closureCalls, ['run-unified-gap']);
  assert.deepEqual(gaps, [
    { runId: 'run-unified-gap', decisionPointId: 'dp-zero', trigger: 'ZERO_HIT' },
    { runId: 'run-unified-gap', decisionPointId: 'dp-none', trigger: 'NO_APPLICABLE_KNOWLEDGE' },
  ]);
});

test('M2/D03 纠正事件以 eventId 幂等登记到统一待学习队列，只带原因枚举与摘要不带自由文本', async () => {
  const gaps: GapCall[] = [];
  const access = {
    unifiedClosure: async (runId: string) => closure(runId),
    unifiedReportGap: async (input: GapCall) => { gaps.push(input); return { gapId: 'gap-1', duplicate: false }; },
  };
  const run = {
    ...terminalRun(),
    knowledge: { ...tenantKnowledge, pluginId: 'dm-dvp' },
    scenario: { id: 'dvp.produce', formation: 'coauthor', match: 'matched' },
    clinicalRoleSelection: { roles: [{ id: 'clinical.dm', version: '2' }] },
    snapshot: { state: 'SUCCEEDED' },
    artifacts: [],
  } as unknown as RunRecord;
  const clinical = {
    roleId: 'clinical.dm', scenario: 'dvp.produce', edc: 'RAVE1', baseline: 'V2', visit: 'W6', form: 'LAB', field: 'RESULT',
    condition: 'SCHEDULED', before: 'OPTIONAL', after: 'REQUIRED', reasonCode: 'PROTOCOL' as const,
  };
  const { artifactDigest, artifactRef } = correctionEvidence(run, [FILE as never], clinical);
  const { capture } = fixture(access, run);
  capture.captureKnowledgeSignal(run, 'revision.manual_edited', 'revision:run-unified-gap:correction:corr-1', {
    note: 'PROTOCOL',
    clinical,
    evidence: {
      runId: 'run-unified-gap', correctionId: 'corr-1', inputDigest: '1'.repeat(64),
      artifactDigest, artifactRef,
    },
  });
  const drained = await capture.drainKnowledgeCaptureOutbox();
  assert.equal(drained.done, 1);
  assert.deepEqual(gaps, [{
    runId: 'run-unified-gap',
    eventId: 'revision:run-unified-gap:correction:corr-1',
    trigger: 'USER_CORRECTION',
    payloadDigest: 'd'.repeat(64),
    categories: ['CLINICAL_REASON:PROTOCOL'],
  }]);
});

test('M2/D03 统一缺口登记失败按既有退避重试，不把事件标为完成', async () => {
  const access = {
    unifiedClosure: async (runId: string) => closure(runId),
    unifiedReportGap: async () => { throw new Error('UNIFIED_UNAVAILABLE'); },
  };
  const { capture, run } = fixture(access);
  capture.captureKnowledge(run);
  const drained = await capture.drainKnowledgeCaptureOutbox();
  assert.equal(drained.done, 0);
  assert.equal(drained.retried, 1);
});

test('M2/D03 未装配统一访问时泵如实零投递（旧 sink 已删除）', async () => {
  const { capture, run } = fixture(undefined);
  capture.captureKnowledge(run);
  const drained = await capture.drainKnowledgeCaptureOutbox();
  assert.equal(drained.claimed, 0);
  assert.equal(drained.done, 0);
});
