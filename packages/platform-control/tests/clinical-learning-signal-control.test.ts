/** 控制面学习信号登记的服务上下文：临床角色 Run 带 roleId/scenario/roleVersion，
 *  非临床角色与无队形 Run 保持原形状；bootstrap 把 config.knowledgeRetrievalGate 装配进服务。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { configureControlService } from '../src/bootstrap.js';
import { createKnowledgeCapture, type KnowledgeCaptureDeps, type KnowledgeCaptureSink } from '../src/learning/knowledge-capture.js';
import { LocalOperatorPolicy } from '../src/policy.js';
import { PlatformControlService, type KnowledgeCaptureEvent } from '../src/service.js';
import type { RunRecord } from '../src/store.js';

const tenantKnowledge = { pluginId: 'kn-p', projectId: 'P1', orgId: 'ORG', region: 'CN' };

function terminalRun(overrides: Record<string, unknown>): RunRecord {
  return {
    runId: 'run-learning', workId: 'work-1', inputDigest: '1'.repeat(64),
    knowledge: tenantKnowledge, snapshot: { state: 'FAILED' }, ...overrides,
  } as unknown as RunRecord;
}

interface QueuedMessage {
  messageId: string;
  claimToken: string;
  attempts: number;
  eventId: string;
  kind: string;
  payload: KnowledgeCaptureEvent;
}

function captureFixture(run: RunRecord) {
  const queue: QueuedMessage[] = [];
  const delivered: Array<{ event: KnowledgeCaptureEvent; context: Record<string, unknown> }> = [];
  const state = { current: run };
  const sink: KnowledgeCaptureSink = ({ event, context }) => {
    delivered.push({ event, context: context as Record<string, unknown> });
    return { outcome: 'PENDING_ANALYSIS' };
  };
  const capture = createKnowledgeCapture({
    store: {
      transaction: <T>(action: () => T) => action(),
      runGet: () => state.current,
      artifacts: () => [],
      knowledgeOutboxEnqueue: (_kind: string, _eventId: string, payload: KnowledgeCaptureEvent) => {
        queue.push({
          messageId: 'msg-1', claimToken: 'claim-1', attempts: 0,
          eventId: payload.eventId, kind: payload.kind, payload,
        });
      },
      knowledgeOutboxClaim: () => queue.map((message) => ({ ...message })),
      knowledgeOutboxComplete: () => true,
      knowledgeOutboxRetry: () => true,
      knowledgeOutboxDeadLetter: () => false,
    },
    runs: { get: () => state.current },
    policy: () => new LocalOperatorPolicy({ allowedProjects: ['P1'] }),
    isClosed: () => false,
    knowledgeAccess: () => undefined,
    knowledgeCaptureSink: () => sink,
    knowledgeScope: () => ({ mode: 'local' }),
    membershipChannel: () => undefined,
    toKnowledgePrincipal: () => { throw new Error('unused'); },
    auditWithRedaction: () => undefined,
    authorizeCorrection: () => undefined,
    runProjectId: () => 'P1',
  } as unknown as KnowledgeCaptureDeps);
  return { capture, delivered };
}

async function deliverContext(run: RunRecord): Promise<Record<string, unknown>> {
  const { capture, delivered } = captureFixture(run);
  capture.captureKnowledge(run);
  const result = await capture.drainKnowledgeCaptureOutbox();
  assert.equal(result.done, 1);
  assert.equal(delivered.length, 1);
  return delivered[0]!.context;
}

test('队形步骤 Run 的学习信号上下文带临床角色、场景与岗位版本', async () => {
  const context = await deliverContext(terminalRun({
    context: { goal: 'g', previousRuns: [], truncated: false,
      formation: { formationId: 'f1', planId: 'p1', stepId: 's1', roleId: 'clinical.dm', attempt: 1 } },
    scenario: { id: 'dvp.produce', formation: 'coauthor', match: 'matched' },
    clinicalRoleSelection: { roles: [{ id: 'clinical.dm', version: '2.0.0' }] },
  }));
  assert.deepEqual(context, {
    ...tenantKnowledge, roleId: 'clinical.dm', scenario: 'dvp.produce', roleVersion: '2.0.0',
  });
});

test('非临床角色不添加岗位上下文（即使队形与场景存在）', async () => {
  const context = await deliverContext(terminalRun({
    context: { goal: 'g', previousRuns: [], truncated: false,
      formation: { formationId: 'f1', planId: 'p1', stepId: 's1', roleId: 'role-a', attempt: 1 } },
    scenario: { id: 'dvp.produce', formation: 'coauthor', match: 'matched' },
    clinicalRoleSelection: { roles: [{ id: 'role-a', version: '1.0.0' }] },
  }));
  assert.deepEqual(context, tenantKnowledge);
  assert.equal('roleId' in context, false);
  assert.equal('scenario' in context, false);
  assert.equal('roleVersion' in context, false);
});

test('无队形的单 Run 不添加岗位上下文', async () => {
  const context = await deliverContext(terminalRun({
    context: { goal: 'g', previousRuns: [], truncated: false },
    scenario: { id: 'dvp.produce', formation: 'single-direct', match: 'matched' },
  }));
  assert.deepEqual(context, tenantKnowledge);
});

test('无队形但带单临床角色选角的单 Run 补充 roleId/scenario/roleVersion', async () => {
  const context = await deliverContext(terminalRun({
    scenario: { id: 'listing.produce', formation: 'single-direct', match: 'matched' },
    clinicalRoleSelection: { roles: [{ id: 'clinical.stats', version: '3.1.0' }] },
  }));
  assert.deepEqual(context, {
    ...tenantKnowledge, roleId: 'clinical.stats', scenario: 'listing.produce', roleVersion: '3.1.0',
  });
});

function gateHarness(): { service: PlatformControlService; calls: string[]; captureCalls: string[] } {
  const calls: string[] = [];
  const captureCalls: string[] = [];
  const db = { prepare: () => ({ run: () => ({ changes: 0 }) }) };
  const service = {
    setFormationEnabled: () => undefined,
    setDecisionSwitches: () => undefined,
    setKnowledgeScope: () => undefined,
    setKnowledgeCommandBinder: () => undefined,
    setKnowledgeBindingPolicy: () => undefined,
    setServiceIdentity: () => undefined,
    getKnowledgeAccess: () => undefined,
    setKnowledgeSnapshotSource: () => undefined,
    setDecisionRouting: () => undefined,
    getStorePort: () => ({ db }),
    setKnowledgeRetrievalGate: (mode: string) => { calls.push(mode); },
    setKnowledgeCaptureGate: (mode: string) => { captureCalls.push(mode); },
  } as unknown as PlatformControlService;
  return { service, calls, captureCalls };
}

for (const mode of ['off', 'observe', 'enforce'] as const) {
  test(`config.knowledgeRetrievalGate=${mode} 装配进服务`, () => {
    const { service, calls } = gateHarness();
    configureControlService(service, { knowledgeRetrievalGate: mode });
    assert.deepEqual(calls, [mode]);
  });
}

test('缺省 knowledgeRetrievalGate 装配为 observe', () => {
  const { service, calls } = gateHarness();
  configureControlService(service, {});
  assert.deepEqual(calls, ['observe']);
});

for (const mode of ['off', 'observe', 'enforce'] as const) {
  test(`config.knowledgeCaptureGate=${mode} 装配进服务`, () => {
    const { service, captureCalls } = gateHarness();
    configureControlService(service, { knowledgeCaptureGate: mode });
    assert.deepEqual(captureCalls, [mode]);
  });
}

test('缺省 knowledgeCaptureGate 装配为 off', () => {
  const { service, captureCalls } = gateHarness();
  configureControlService(service, {});
  assert.deepEqual(captureCalls, ['off']);
});
