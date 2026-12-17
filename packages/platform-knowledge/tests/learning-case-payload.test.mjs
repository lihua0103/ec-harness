/** WP-B：学习个案开案的受控语义合同——learningCaseOpen 接受带 payloadVersion/semantics 的
 *  sourceEvent 并透传进 case 记录；artifactDigest 有则保留；旧形状（无这些键）行为完全不变；
 *  note 界 / evidence.runId 一致性越界即拒绝（既有 LEARNING_CASE_SOURCE_INVALID 错误码）；
 *  semantics 不参与 (tenant, pluginId, eventId, hypothesisKey) 幂等键，租户隔离不回归。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { safeChecker } from './fixtures/safe-catalogue.mjs';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-learn-payload-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  return {
    service,
    close: () => {
      service.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

const context = (overrides = {}) => ({ pluginId: 'dm-dvp', projectId: 'PROJ-A', orgId: 'acme', region: 'eu', ...overrides });
const hypothesisKey = 'missing-vs-na';

/** 与控制面 v2 事件同形状（真实事件绑定）；over 覆盖/追加扩展键。 */
const sourceEvent = (over = {}) => ({
  eventId: 'revision:run-42:correction:corr-1',
  contributor: 'platform-control',
  projectionVersion: 'l01-case/1',
  kind: 'revision.manual_edited',
  runId: 'run-42',
  inputDigest: 'a'.repeat(64),
  ...over,
});

const semantics = (over = {}) => ({
  note: '有显式不适用证据时不计为缺失',
  evidence: { runId: 'run-42', correctionId: 'corr-1' },
  ...over,
});

test('开案带 semantics：payloadVersion:2 与 semantics 原样透传进 case 记录', () => {
  const { service, close } = makeService();
  try {
    const opened = service.learningCaseOpen(context(), {
      sourceEvent: sourceEvent({ payloadVersion: 2, semantics: semantics() }),
      hypothesisKey,
    });
    assert.equal(opened.duplicate, false);
    assert.equal(opened.case.sourceEvent.payloadVersion, 2);
    assert.deepEqual(opened.case.sourceEvent.semantics, semantics(), 'semantics 段随个案留痕');
    assert.equal(opened.case.sourceEvent.semantics?.evidence.correctionId, 'corr-1');
  } finally {
    close();
  }
});

test('开案带 artifactDigest：有则保留；旧形状（无扩展键）行为不变', () => {
  const { service, close } = makeService();
  try {
    const withDigest = service.learningCaseOpen(context(), {
      sourceEvent: sourceEvent({ artifactDigest: 'sha256-artifact' }),
      hypothesisKey,
    });
    assert.equal(withDigest.case.sourceEvent.artifactDigest, 'sha256-artifact');
    const legacy = service.learningCaseOpen(context({ projectId: 'PROJ-B' }), {
      sourceEvent: sourceEvent({ eventId: 'run-legacy', runId: 'run-legacy' }),
      hypothesisKey,
    });
    assert.equal(legacy.duplicate, false);
    assert.ok(legacy.case.caseId);
    assert.equal('payloadVersion' in legacy.case.sourceEvent, false, '旧形状不带 payloadVersion');
    assert.equal('semantics' in legacy.case.sourceEvent, false, '旧形状不带 semantics');
    assert.equal('artifactDigest' in legacy.case.sourceEvent, false, '旧形状不带 artifactDigest');
    assert.deepEqual(
      { ...legacy.case.sourceEvent },
      {
        eventId: 'run-legacy',
        contributor: 'platform-control',
        projectionVersion: 'l01-case/1',
        kind: 'revision.manual_edited',
        runId: 'run-legacy',
        inputDigest: 'a'.repeat(64),
      },
      '旧形状解析结果键集合不变',
    );
  } finally {
    close();
  }
});

test('越界拒绝：note 空/超 2000、evidence.runId 不一致、payloadVersion 非 2、artifactDigest 越界形态', () => {
  const { service, close } = makeService();
  try {
    const open = (source) => service.learningCaseOpen(context(), { sourceEvent: source, hypothesisKey });
    assert.throws(() => open(sourceEvent({ payloadVersion: 2, semantics: semantics({ note: '' }) })),
      /LEARNING_CASE_SOURCE_INVALID/, '空 note');
    assert.throws(() => open(sourceEvent({ payloadVersion: 2, semantics: semantics({ note: '   ' }) })),
      /LEARNING_CASE_SOURCE_INVALID/, '空白 note');
    assert.throws(() => open(sourceEvent({ payloadVersion: 2, semantics: semantics({ note: '界'.repeat(2001) }) })),
      /LEARNING_CASE_SOURCE_INVALID/, '超 2000 note');
    assert.throws(() => open(sourceEvent({ payloadVersion: 2, semantics: semantics({ evidence: { runId: 'run-other' } }) })),
      /LEARNING_CASE_SOURCE_INVALID/, 'evidence.runId 与顶层 runId 不一致');
    assert.throws(() => open(sourceEvent({ payloadVersion: 3, semantics: semantics() })),
      /LEARNING_CASE_SOURCE_INVALID/, 'payloadVersion 非 2');
    assert.throws(() => open(sourceEvent({ artifactDigest: '含 空白' })),
      /LEARNING_CASE_SOURCE_INVALID/, 'artifactDigest 越界形态');
  } finally {
    close();
  }
});

test('租户幂等不回归：semantics 不参与幂等键；同租户重开返回原案，跨租户各自开案', () => {
  const { service, close } = makeService();
  try {
    const input = { sourceEvent: sourceEvent({ payloadVersion: 2, semantics: semantics() }), hypothesisKey };
    const opened = service.learningCaseOpen(context(), input);
    assert.equal(opened.duplicate, false);
    // 同键不同 semantics：幂等键仍只认 (tenant, pluginId, eventId, hypothesisKey)。
    const reopened = service.learningCaseOpen(context(), {
      sourceEvent: sourceEvent({ payloadVersion: 2, semantics: semantics({ note: '不同备注' }) }),
      hypothesisKey,
    });
    assert.equal(reopened.duplicate, true, 'semantics 不参与幂等键');
    assert.equal(reopened.case.caseId, opened.case.caseId);
    // 跨租户同事件：各自开案，互不可见。
    const otherTenant = service.learningCaseOpen(context({ orgId: 'other', region: 'us' }), input);
    assert.equal(otherTenant.duplicate, false);
    assert.notEqual(otherTenant.case.caseId, opened.case.caseId);
    assert.equal(service.learningCases(context()).length, 1, '同租户仍只有一行');
  } finally {
    close();
  }
});
