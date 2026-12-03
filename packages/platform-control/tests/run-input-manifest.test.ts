// KT-2 / 架构 §13 D-GAP1：Run 创建时冻结"输入工件类型清单"。
// 只冻结类型标签与摘要（不含正文/路径）；未声明如实缺省；形状非法零写入；重试继承同一份输入清单。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { buildRunInputManifest } from '@ec-clinical/platform-knowledge/retrieval';
import { draft } from './helpers.js';
import type { Principal } from '../src/policy.js';

const operator: Principal = { actorId: 'session:input-manifest-test', kind: 'operator' };

class NoopExecutor implements RunExecutor {
  readonly kind = 'noop';
  async dispatch() {
    return { launchId: 'launch-manifest-1', fencingToken: 1 };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-input-manifest-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new NoopExecutor());
  service.registerApp(draft('listing'), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork(
    { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '输入工件清单' },
    operator,
  );
  return { root, service, workId: work.workId };
};

test('a declared input manifest is frozen with a recomputable digest and audited', async () => {
  const { root, service, workId } = await setup();
  try {
    const run = service.createWorkRun(workId, { goal: 'synthetic' }, operator, {
      inputArtifacts: ['visit_activation_config', 'als_form_visit_matrix', 'visit_activation_config'],
    });
    const expected = buildRunInputManifest(['visit_activation_config', 'als_form_visit_matrix']);
    assert.deepEqual(run.inputManifest?.artifacts, expected.artifacts, '规范化：去重 + 字典序');
    assert.equal(run.inputManifest?.digest, expected.digest);
    // 读回同一份冻结事实（持久化在 Run 记录体里，不从输入正文重算）。
    const reread = service.getRun(run.runId, operator);
    assert.deepEqual(reread.inputManifest, run.inputManifest);
    const audits = service.audit(0, 100, operator).items;
    const audit = audits.find((entry) => entry.action === 'RUN_INPUT_MANIFEST_DECLARED' && entry.target === run.runId);
    assert.ok(audit, '声明留审计');
    assert.equal((audit?.details as { digest?: string }).digest, expected.digest);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('an undeclared input manifest stays absent and is recorded honestly', async () => {
  const { root, service, workId } = await setup();
  try {
    const run = service.createWorkRun(workId, {}, operator);
    assert.equal(run.inputManifest, undefined, '不猜测、不从输入正文推断');
    const audit = service.audit(0, 100, operator).items
      .find((entry) => entry.action === 'RUN_INPUT_MANIFEST_ABSENT' && entry.target === run.runId);
    assert.ok(audit, '缺省也留审计');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('an invalid manifest is refused before any write', async () => {
  const { root, service, workId } = await setup();
  try {
    for (const bad of [[], ['Not-A-Token'], ['ok', 1] as unknown as string[]]) {
      assert.throws(
        () => service.createWorkRun(workId, {}, operator, { inputArtifacts: bad as string[] }),
        (error: unknown) => error instanceof Error && error.message === 'RUN_INPUT_MANIFEST_INVALID',
      );
    }
    assert.equal(service.runsForWork(workId, 0, 10, operator).total, 0, '拒绝即零写入');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('retry inherits the frozen manifest and may replace it explicitly', async () => {
  const { root, service, workId } = await setup();
  try {
    const original = service.createWorkRun(workId, { goal: 'synthetic' }, operator, {
      inputArtifacts: ['protocol_schedule_table'],
    });
    await service.cancelRun(original.runId, original.snapshot.revision, operator);
    const inherited = service.retryRun(original.runId, operator);
    assert.deepEqual(inherited.inputManifest, original.inputManifest, '重试冻结同一份输入 → 继承清单');

    await service.cancelRun(inherited.runId, inherited.snapshot.revision, operator);
    const replaced = service.retryRun(inherited.runId, operator, {
      inputArtifacts: ['protocol_schedule_table', 'event_window_correction'],
    });
    assert.deepEqual(replaced.inputManifest?.artifacts, ['event_window_correction', 'protocol_schedule_table']);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
