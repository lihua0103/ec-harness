/** MDL-02 用例：角色级模型路由是复核异族校验的事实来源——管理面写一行、派发面只读；复核 Run
 *  派发真的按路由取模型：显式异族才放行，同族当场拒绝，未配复核模型标「同族审阅」并留档，
 *  写作角色未配模型如实记未路由（不拿别的角色模型顶替，也不伪装成异族）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:mdl-02', kind: 'operator' };
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 录音执行器：派发即返回在途句柄；本用例只关心路由事实与审计，不推进 Run 结局。 */
const recordingExecutor: RunExecutor = {
  kind: 'recording',
  async dispatch(input) {
    return { launchId: input.launchId ?? 'launch', fencingToken: input.fencingToken ?? 1 };
  },
  async cancel() {
    return true;
  },
};

interface Ctx {
  root: string;
  service: PlatformControlService;
  workId: string;
  sourceRunId: string;
}

/** 夹具：登记应用 + 默认发布 + 一个 Work 与一条源 Run（复核 Run 的归属对象）。 */
const setup = async (): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-mdl-02-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), recordingExecutor);
  service.registerApp(draft(), operator);
  service.registerModelCatalog({
    catalogId: 'deployment.default', runtimeBundleDigest: 'b'.repeat(64), defaultSelectionId: 'model-a',
    entries: ['model-a', 'model-b'].map(selectionId => ({
      selectionId, model: selectionId, provider: 'provider-demo', displayName: selectionId,
      adapter: 'dsh-llm-demo', enabled: true, verification: 'provider-declared',
    })),
  }, operator);
  service.setModelPreference('model-a', operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork(
    { projectId: 'SYN-MDL-02', appId: 'listing', appVersion: '1.0.0', title: '复核模型路由' },
    operator,
  );
  const source = service.createWorkRun(work.workId, { goal: 'source-run' }, operator);
  return { root, service, workId: work.workId, sourceRunId: source.runId };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

/** 取复核路由审计行（按动作过滤，最新的在前）。 */
const routedRows = (service: PlatformControlService) =>
  service.audit(0, 100, operator).items.filter((entry) => entry.action === 'PEER_REVIEW_ROUTED');

test('MDL-02: 角色级模型路由可写可读，缺字段按稳定码拒绝', async () => {
  const ctx = await setup();
  try {
    const written = ctx.service.setRoleModelRouting({ roleId: 'clinical.qc', modelId: 'model-b', family: 'family-b' }, operator);
    assert.equal(written.roleId, 'clinical.qc');
    assert.equal(written.family, 'family-b');
    const rows = ctx.service.listRoleModelRouting(operator);
    assert.equal(rows.length, 1);
    assert.deepEqual({ roleId: rows[0]!.roleId, modelId: rows[0]!.modelId, family: rows[0]!.family }, {
      roleId: 'clinical.qc',
      modelId: 'model-b',
      family: 'family-b',
    });
    for (const bad of [
      { roleId: ' ', modelId: 'model-b', family: 'family-b' },
      { roleId: 'clinical.qc', modelId: '', family: 'family-b' },
      { roleId: 'clinical.qc', modelId: 'model-b', family: '' },
    ]) {
      assert.throws(() => ctx.service.setRoleModelRouting(bad, operator), isPlatformError('MODEL_ROUTE_INVALID'));
    }
  } finally {
    await teardown(ctx);
  }
});

test('MDL-02: 复核派发按路由取异族模型，并把路由事实写进审计', async () => {
  const ctx = await setup();
  try {
    ctx.service.setRoleModelRouting({ roleId: 'role.producer', modelId: 'model-a', family: 'family-a' }, operator);
    ctx.service.setRoleModelRouting({ roleId: 'clinical.qc', modelId: 'model-b', family: 'family-b' }, operator);
    const spec = await ctx.service.createPeerReviewRun(ctx.workId, {
      sourceRunId: ctx.sourceRunId,
      reviewerRoleId: 'clinical.qc',
      writingRoleIds: ['role.producer'],
      visibleInputs: [],
    }, operator);
    const rows = routedRows(ctx.service).filter((entry) => entry.target === spec.runId);
    assert.equal(rows.length, 1);
    const details = rows[0]!.details as {
      routed: boolean;
      writerModelId: string;
      reviewerModelId: string;
      sameFamilyReview: boolean;
    };
    assert.equal(details.routed, true);
    assert.equal(details.writerModelId, 'model-a');
    assert.equal(details.reviewerModelId, 'model-b');
    const frozen = ctx.service.getRun(spec.runId, operator).model;
    assert.equal(frozen?.selectionId, details.reviewerModelId);
    assert.equal(frozen?.selectionSource, 'explicit');
    assert.equal(details.sameFamilyReview, false);
  } finally {
    await teardown(ctx);
  }
});

test('MDL-02: 复核模型与写作模型同族时派发前拒绝，一条复核 Run 都不建', async () => {
  const ctx = await setup();
  try {
    ctx.service.setRoleModelRouting({ roleId: 'role.producer', modelId: 'model-a', family: 'family-a' }, operator);
    ctx.service.setRoleModelRouting({ roleId: 'clinical.qc', modelId: 'model-a2', family: 'family-a' }, operator);
    await assert.rejects(
      () => ctx.service.createPeerReviewRun(ctx.workId, {
        sourceRunId: ctx.sourceRunId,
        reviewerRoleId: 'clinical.qc',
        writingRoleIds: ['role.producer'],
        visibleInputs: [],
      }, operator),
      isPlatformError('MODEL_REVIEW_SAME_FAMILY'),
    );
    assert.equal(routedRows(ctx.service).length, 0);
  } finally {
    await teardown(ctx);
  }
});

test('MDL-02: 未配复核模型时退回写作族并标同族审阅；写作角色未配模型时如实记未路由', async () => {
  const ctx = await setup();
  try {
    // 只配写作角色：复核角色取不到显式模型 → 退回写作族，sameFamilyReview=true（记录在案）。
    ctx.service.setRoleModelRouting({ roleId: 'role.producer', modelId: 'model-a', family: 'family-a' }, operator);
    const fallback = await ctx.service.createPeerReviewRun(ctx.workId, {
      sourceRunId: ctx.sourceRunId,
      reviewerRoleId: 'clinical.qc',
      writingRoleIds: ['role.producer'],
      visibleInputs: [],
    }, operator);
    const fallbackDetails = routedRows(ctx.service)
      .filter((entry) => entry.target === fallback.runId)[0]!.details as {
        routed: boolean;
        reviewerModelId: string;
        sameFamilyReview: boolean;
      };
    assert.equal(fallbackDetails.routed, true);
    assert.equal(fallbackDetails.reviewerModelId, 'model-a');
    assert.equal(fallbackDetails.sameFamilyReview, true);

    // 写作角色也未配模型：无法确认异族 → 不猜族，如实记未路由（另一个 Work，避免同 Work 活动槽与幂等键干扰）。
    const work2 = ctx.service.createWork(
      { projectId: 'SYN-MDL-02-B', appId: 'listing', appVersion: '1.0.0', title: '复核模型路由未配置' },
      operator,
    );
    const source2 = ctx.service.createWorkRun(work2.workId, { goal: 'source-run-b' }, operator);
    const other = await ctx.service.createPeerReviewRun(work2.workId, {
      sourceRunId: source2.runId,
      reviewerRoleId: 'clinical.qc',
      writingRoleIds: ['role.unknown'],
      visibleInputs: [],
    }, operator);
    const unresolved = routedRows(ctx.service).filter((entry) => entry.target === other.runId)[0]!.details as {
      routed: boolean;
      reason: string;
    };
    assert.equal(unresolved.routed, false);
    assert.equal(unresolved.reason, 'WRITER_MODEL_UNCONFIGURED');
  } finally {
    await teardown(ctx);
  }
});

test('MDL-02: 复核路由在模型目录中缺失时拒绝，不回退写作者偏好，不留成功审计', async () => {
  const ctx = await setup();
  try {
    ctx.service.setRoleModelRouting({ roleId: 'role.producer', modelId: 'model-a', family: 'family-a' }, operator);
    ctx.service.setRoleModelRouting({ roleId: 'clinical.qc', modelId: 'model-missing', family: 'family-b' }, operator);
    await assert.rejects(() => ctx.service.createPeerReviewRun(ctx.workId, {
      sourceRunId: ctx.sourceRunId, reviewerRoleId: 'clinical.qc', writingRoleIds: ['role.producer'], visibleInputs: [],
    }, operator), isPlatformError('MODEL_SELECTION_UNKNOWN'));
    assert.equal(routedRows(ctx.service).length, 0);
  } finally {
    await teardown(ctx);
  }
});
