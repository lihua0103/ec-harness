/** P0-P1 / AF-3 残留：控制面 captureSafeAbstract 包装层必须把权威侧 LEARNING_DISABLED
 *  透传为 NO_OUTPUT 停用终态回执，不得折成 RETRY 重试指令（权威侧 KT-0a 已接，此处补控制面）。
 *  启用态行为逐字节不变：成功原样透传（同一引用）、非停用错误仍折 RETRY/KNOWLEDGE_CAPTURE_RETRY。
 *  全部合成数据；两个通道的错误形态都按权威侧原样（进程内 rethrow / HTTP error 字段原词）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { LocalOperatorPolicy, type Principal } from '../src/policy.js';
import { InProcessKnowledgeAccess, type KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import type { SafeCaptureInput, SafeCaptureResult } from '@ec-clinical/platform-knowledge/safety';

const operator: Principal = { actorId: 'session:capture-disabled', kind: 'operator' };

const payload = (caseId: string): SafeCaptureInput => ({
  schemaVersion: 1,
  idempotencyKey: randomUUID(),
  sourceCaseId: caseId,
  abstraction: {
    applicability: ['Synthetic duplicate-row marking'],
    method: 'Mark each synthetic duplicate member by an explicit key without filtering other rows.',
    validationStrategy: 'narrow claim',
    limitations: ['Synthetic only; not a clinical claim.'],
    syntheticCases: [{ input: 'A,A,B', expected: 'true,true,false' }],
    version: '1.0.0',
  },
});

const stubbed = (impl: () => Promise<SafeCaptureResult> | SafeCaptureResult): KnowledgeAccess =>
  ({ captureSafeAbstract: () => impl() }) as unknown as KnowledgeAccess;

const rig = (access: KnowledgeAccess) => {
  const root = mkdtempSync(join(tmpdir(), 'ctrl-capture-disabled-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, new LocalOperatorPolicy({ allowedProjects: ['PROJ-A'] }));
  service.setKnowledgeAccess(access);
  return {
    service,
    close: () => {
      service.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

test('disabled signal is a terminal NO_OUTPUT receipt with the disable code, never a retry instruction', async () => {
  const { service, close } = rig(stubbed(() => {
    throw new Error('LEARNING_DISABLED');
  }));
  try {
    const result = await service.captureSafeAbstract(operator, 'dm-dvp', payload(randomUUID()));
    assert.equal(result.status, 'NO_OUTPUT');
    assert.equal((result as { code?: string }).code, 'LEARNING_DISABLED');
    assert.ok(!JSON.stringify(result).includes('RETRY'), '停用回执不得携带任何重试提示');
  } finally {
    close();
  }
});

test('transport errors still fold to RETRY exactly as before (enabled-path behaviour byte-identical)', async () => {
  const { service, close } = rig(stubbed(() => {
    throw new Error('fetch failed: ECONNRESET transport diagnostics would go here');
  }));
  try {
    const result = await service.captureSafeAbstract(operator, 'dm-dvp', payload(randomUUID()));
    assert.equal(result.status, 'RETRY');
    assert.equal((result as { code?: string }).code, 'KNOWLEDGE_CAPTURE_RETRY');
  } finally {
    close();
  }
});

test('success passes through untouched (same object reference, no reshaping)', async () => {
  const delivered: SafeCaptureResult = { status: 'DELIVERED', knowledgeId: 'k-synth', revision: 3, duplicate: true };
  const { service, close } = rig(stubbed(() => delivered));
  try {
    const result = await service.captureSafeAbstract(operator, 'dm-dvp', payload(randomUUID()));
    assert.equal(result, delivered, '成功回执必须原样透传');
  } finally {
    close();
  }
});

test('end-to-end through the real authority: flag DISABLED → NO_OUTPUT receipt, no candidate, re-enabled path unchanged', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctrl-capture-disabled-e2e-'));
  const knowledge = new KnowledgeService(join(root, 'knowledge.sqlite'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, new LocalOperatorPolicy({ allowedProjects: ['PROJ-A'] }));
  service.setKnowledgeAccess(new InProcessKnowledgeAccess(knowledge));
  const knowledgeOperator = { pluginId: 'dm-dvp', orgId: 'org-a', region: 'cn', actorId: 'synthetic-operator', kind: 'operator' } as const;
  const context = { pluginId: 'dm-dvp', projectId: 'PROJ-A', orgId: 'org-a', region: 'cn' };
  try {
    const opened = knowledge.learningCaseOpen(context, {
      sourceEvent: { eventId: 'run-synth-1', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-synth-1' },
      hypothesisKey: 'PENDING_ANALYSIS',
    });
    knowledge.setLearningEnabled(knowledgeOperator, false);
    const disabled = await service.captureSafeAbstract(operator, 'dm-dvp', payload(opened.case.caseId));
    assert.equal(disabled.status, 'NO_OUTPUT');
    assert.equal((disabled as { code?: string }).code, 'LEARNING_DISABLED');
    assert.equal(knowledge.search(context, { states: ['CANDIDATE'] }).total, 0, '停用时不留候选');

    // 启用态行为与修复前逐字节一致：非停用错误（此处为本地无项目上下文）仍折 RETRY。
    knowledge.setLearningEnabled(knowledgeOperator, true);
    const enabled = await service.captureSafeAbstract(operator, 'dm-dvp', payload(opened.case.caseId));
    assert.equal(enabled.status, 'RETRY');
    assert.equal((enabled as { code?: string }).code, 'KNOWLEDGE_CAPTURE_RETRY');
  } finally {
    service.close();
    knowledge.close();
    rmSync(root, { recursive: true, force: true });
  }
});
