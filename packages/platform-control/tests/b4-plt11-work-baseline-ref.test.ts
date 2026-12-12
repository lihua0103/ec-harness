/** 批次 4 PLT-11：Run 记录固化 workBaselineRef，他岗读绑定被拒。
 *  - 同 Work 的源 Run 与复核 Run 解析同一基线引用（workId+版本+投影摘要）；
 *  - 只有 Run 自己冻结的岗位能读该 Run 的基线绑定；他岗/无岗位一律拒绝。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, runWorkBaselineRefOf } from '../src/service.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:plt11', kind: 'operator' };

const withService = async (action: (service: PlatformControlService) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), 'b4-plt11-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, {
    requireArtifacts: false,
  });
  try {
    await action(service);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
};

test('PLT-11：同 Work 两个角色 Run 共用基线引用，他岗读绑定被拒', async () => {
  await withService(async (service) => {
    service.registerApp(draft('ec.plt11'), operator);
    service.setDefaultRelease('ec.plt11', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-PLT11', appId: 'ec.plt11', appVersion: '1.0.0', title: '基线引用' },
      operator,
    );
    const baseline = service.recordWorkBaseline({
      workId: work.workId,
      sourceRunId: 'run-plt11-seed',
      edcDeclaration: 'Rave',
      bindings: [
        { roleId: 'clinical.dm', bindingRef: 'bind-dm', context: { inputs: ['清单'], lens: 'dm' } },
        { roleId: 'clinical.qc', bindingRef: 'bind-qc', context: { inputs: ['清单', '基准件'], lens: 'qc' } },
      ],
      createdAt: '2026-12-12T00:00:00.000Z',
    });
    const source = service.createWorkRun(work.workId, { goal: '主笔' }, operator);
    const review = await service.createPeerReviewRun(
      work.workId,
      { sourceRunId: source.runId, reviewerRoleId: 'clinical.qc', writingRoleIds: ['clinical.dm'], visibleInputs: ['清单'] },
      operator,
    );

    const sourceRef = service.runWorkBaselineRef(source.runId);
    const reviewRef = service.runWorkBaselineRef(review.runId);
    assert.deepEqual(sourceRef, {
      workId: work.workId,
      baselineVersion: baseline.baselineVersion,
      projectionDigest: baseline.projectionDigest,
    });
    assert.deepEqual(reviewRef, sourceRef, '同 Work 的 Run 解析同一基线');
    assert.notEqual(source.runId, review.runId);
    assert.deepEqual(runWorkBaselineRefOf(service.getRun(review.runId, operator)), reviewRef);

    // 本岗可读自己的绑定。
    const qcBinding = service.runBaselineBinding(review.runId, 'clinical.qc');
    assert.ok(qcBinding !== undefined);
    assert.equal(qcBinding!.bindingRef, 'bind-qc');
    // 他岗读绑定被拒；无岗位的源 Run 读任何岗位绑定也被拒。
    assert.throws(
      () => service.runBaselineBinding(review.runId, 'clinical.dm'),
      (error: unknown) => (error as { code?: string }).code === 'ROLE_BINDING_CROSS_ROLE_DENIED',
    );
    assert.throws(
      () => service.runBaselineBinding(source.runId, 'clinical.qc'),
      (error: unknown) => (error as { code?: string }).code === 'ROLE_BINDING_CROSS_ROLE_DENIED',
    );
  });
});

test('PLT-11：首个 Run 自动封存基线后引用指向该版本', async () => {
  await withService(async (service) => {
    service.registerApp(draft('ec.plt11b'), operator);
    service.setDefaultRelease('ec.plt11b', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-PLT11', appId: 'ec.plt11b', appVersion: '1.0.0', title: '自动封存' },
      operator,
    );
    const run = service.createWorkRun(work.workId, { goal: '自动封存' }, operator);
    // PLT-01：建 Work 之后首个 Run 创建即封存基线，引用逐字指向该版本（不是按最新值回填）。
    const { baseline } = service.workBaseline(work.workId);
    assert.ok(baseline !== undefined);
    assert.equal(baseline!.sourceRunId, run.runId);
    assert.deepEqual(service.runWorkBaselineRef(run.runId), {
      workId: work.workId,
      baselineVersion: baseline!.baselineVersion,
      projectionDigest: baseline!.projectionDigest,
    });
  });
});
