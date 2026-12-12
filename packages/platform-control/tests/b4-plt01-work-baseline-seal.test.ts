/** 批次 4 PLT-01：Work 承诺执行时封存基线，派发前复核投影。
 *  - 首个 Run 创建即在冻结事务内封存基线（应用发布/运行包/知识快照/档案修订/模型路由，有则登记）；
 *  - 同 Work 后派角色 Run 仍解析同一基线，不重复封存、不改旧版本；
 *  - 换默认发布只影响新 Work，旧 Work 的基线与投影摘要不变；
 *  - 库内投影被改动（摘要不符/基线行缺失）后派发被拒，Run 保持 QUEUED。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import type { PlatformStore } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import { PlatformError } from '../src/registry.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:plt01', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:plt01', kind: 'service' };
// 测试专用：只为在派发前改动库内基线，验证强制点真的读库。
const probe = (service: PlatformControlService) => service as unknown as { store: PlatformStore };
const isCode = (wanted: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === wanted;

const catalogDraft = () => ({
  catalogId: 'deployment.default',
  runtimeBundleDigest: 'b'.repeat(64),
  defaultSelectionId: 'model.flash',
  entries: [{
    selectionId: 'model.flash',
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    displayName: 'DeepSeek-Flash',
    adapter: 'dsh-llm-deepseek',
    enabled: true,
    verification: 'provider-declared',
    parameters: { maxTokens: true },
  }],
});

const withService = async (action: (service: PlatformControlService) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), 'b4-plt01-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, {
    requireArtifacts: false,
  });
  try {
    service.registerApp(draft('ec.plt01'), operator);
    service.setDefaultRelease('ec.plt01', '1.0.0', { expectedRevision: null }, operator);
    service.registerModelCatalog(catalogDraft(), operator);
    await action(service);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
};

test('PLT-01：首个 Run 创建即封存基线，已解析事实逐段落库', async () => {
  await withService(async (service) => {
    const work = service.createWork(
      { projectId: 'SYN-PLT01', appId: 'ec.plt01', appVersion: '1.0.0', title: '基线封存' },
      operator,
    );
    assert.equal(service.workBaseline(work.workId).baseline, undefined, '建 Work 本身不封存基线');
    const run = service.createWorkRun(work.workId, { goal: '首个运行' }, operator);

    const { baseline, bindings } = service.workBaseline(work.workId);
    assert.ok(baseline !== undefined, '首个 Run 创建时封存基线');
    assert.equal(baseline!.baselineVersion, 1);
    assert.equal(baseline!.sourceRunId, run.runId, '来源 Run 就是本 Run');
    const app = service.getApp('ec.plt01', '1.0.0', operator);
    assert.deepEqual(baseline!.release, {
      releaseId: 'ec.plt01:1.0.0',
      version: 1,
      manifestDigest: app.releaseDigest,
    });
    assert.equal(baseline!.runPackageDigest, 'b'.repeat(64));
    assert.equal(baseline!.routing?.selectionId, 'model.flash');
    // 没有项目档案/知识快照/岗位上下文时不编造：字段缺省，绑定为空。
    assert.equal(baseline!.profileRevision ?? null, null);
    assert.equal(baseline!.knowledgeSnapshotDigest ?? null, null);
    assert.deepEqual(bindings, []);
    assert.deepEqual(service.runWorkBaselineRef(run.runId), {
      workId: work.workId,
      baselineVersion: 1,
      projectionDigest: baseline!.projectionDigest,
    });
  });
});

test('PLT-01：同 Work 后派两个角色 Run 仍解析同一基线', async () => {
  await withService(async (service) => {
    const work = service.createWork(
      { projectId: 'SYN-PLT01', appId: 'ec.plt01', appVersion: '1.0.0', title: '多角色同基线' },
      operator,
    );
    const source = service.createWorkRun(work.workId, { goal: '主笔' }, operator);
    const review = await service.createPeerReviewRun(work.workId, {
      sourceRunId: source.runId,
      reviewerRoleId: 'clinical.qc',
      writingRoleIds: ['clinical.dm'],
      visibleInputs: ['清单'],
    }, operator);

    const ref = service.runWorkBaselineRef(source.runId);
    assert.ok(ref !== undefined);
    assert.deepEqual(service.runWorkBaselineRef(review.runId), ref, '复核岗位 Run 解析同一基线');
    const { baseline } = service.workBaseline(work.workId);
    assert.equal(baseline!.baselineVersion, 1, '不重复封存新版本');
    assert.equal(baseline!.sourceRunId, source.runId, '来源 Run 不被后派 Run 顶替');
  });
});

test('PLT-01：换默认发布只影响新 Work，旧 Work 基线不变', async () => {
  await withService(async (service) => {
    const oldWork = service.createWork(
      { projectId: 'SYN-PLT01', appId: 'ec.plt01', appVersion: '1.0.0', title: '旧版工作' },
      operator,
    );
    service.createWorkRun(oldWork.workId, { goal: '旧版运行' }, operator);
    const before = service.workBaseline(oldWork.workId).baseline;
    assert.ok(before !== undefined);

    service.registerApp(draft('ec.plt01', '1.0.1'), operator);
    const pointer = service.defaultRelease('ec.plt01', operator);
    service.setDefaultRelease('ec.plt01', '1.0.1', { expectedRevision: pointer!.revision }, operator);
    const newWork = service.createWork(
      { projectId: 'SYN-PLT01', appId: 'ec.plt01', appVersion: '1.0.1', title: '新版工作' },
      operator,
    );
    service.createWorkRun(newWork.workId, { goal: '新版运行' }, operator);

    assert.deepEqual(service.workBaseline(oldWork.workId).baseline, before, '旧 Work 基线与投影摘要不变');
    const fresh = service.workBaseline(newWork.workId).baseline;
    assert.equal(fresh!.release?.releaseId, 'ec.plt01:1.0.1');
    assert.notEqual(fresh!.projectionDigest, before.projectionDigest, '新 Work 按新发布封存');
  });
});

test('PLT-01：库内投影被改动或缺失时禁止派发', async () => {
  await withService(async (service) => {
    const tampered = service.createWork(
      { projectId: 'SYN-PLT01', appId: 'ec.plt01', appVersion: '1.0.0', title: '投影被改' },
      operator,
    );
    const tamperedRun = service.createWorkRun(tampered.workId, { goal: '待派发' }, operator);
    probe(service).store.db
      .prepare('UPDATE work_baselines SET projection_digest=? WHERE work_id=?')
      .run('0'.repeat(64), tampered.workId);
    await assert.rejects(
      service.dispatchRun(tamperedRun.runId, tamperedRun.snapshot.revision, supervisor),
      isCode('PROJECTION_MISMATCH'),
    );
    assert.equal(service.getRun(tamperedRun.runId, operator).snapshot.state, 'QUEUED', '被拒后 Run 保持 QUEUED');

    const missing = service.createWork(
      { projectId: 'SYN-PLT01', appId: 'ec.plt01', appVersion: '1.0.0', title: '基线被删' },
      operator,
    );
    const missingRun = service.createWorkRun(missing.workId, { goal: '待派发' }, operator);
    probe(service).store.db.prepare('DELETE FROM work_baselines WHERE work_id=?').run(missing.workId);
    await assert.rejects(
      service.dispatchRun(missingRun.runId, missingRun.snapshot.revision, supervisor),
      isCode('PROJECTION_MISMATCH'),
    );
    assert.equal(service.getRun(missingRun.runId, operator).snapshot.state, 'QUEUED');
  });
});

test('PLT-01：已登记的基线不被自动封存覆盖', async () => {
  await withService(async (service) => {
    const work = service.createWork(
      { projectId: 'SYN-PLT01', appId: 'ec.plt01', appVersion: '1.0.0', title: '沿用登记基线' },
      operator,
    );
    const manual = service.recordWorkBaseline({
      workId: work.workId,
      sourceRunId: 'run-plt01-manual',
      edcDeclaration: 'Rave',
      bindings: [{ roleId: 'clinical.dm', bindingRef: 'bind-dm', context: { inputs: ['清单'] } }],
      createdAt: '2026-12-12T00:00:00.000Z',
    });
    const run = service.createWorkRun(work.workId, { goal: '沿用' }, operator);
    const { baseline } = service.workBaseline(work.workId);
    assert.equal(baseline!.baselineVersion, manual.baselineVersion);
    assert.equal(baseline!.projectionDigest, manual.projectionDigest);
    assert.equal(baseline!.edcDeclaration, 'Rave');
    assert.deepEqual(service.runWorkBaselineRef(run.runId), {
      workId: work.workId,
      baselineVersion: manual.baselineVersion,
      projectionDigest: manual.projectionDigest,
    });
  });
});
