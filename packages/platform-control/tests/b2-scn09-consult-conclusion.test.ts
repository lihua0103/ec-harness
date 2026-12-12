/** 批次 2 SCN-09：会诊产出必须是结构化结论 + 证据引用。
 *  纯解析用例覆盖形状（总述/议题/异议/引用）；服务用例只打真实入口，验证落库、覆盖与审计。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { parseConsultConclusion, consultConclusionOf } from '../src/scenarios/consult-conclusion.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:scn09', kind: 'operator' };

class NoopExecutor implements RunExecutor {
  readonly kind = 'b2-scn09-noop';
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    return { launchId: input.launchId ?? 'launch-scn09', fencingToken: input.fencingToken ?? 1 };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const conclusion = {
  summary: '三份专家意见一致：V1 方案可进入构建',
  conclusions: [
    { topic: 'EDC 字段口径', conclusion: '按 ODM 1.3 映射', evidenceRefs: ['spec#L120-L128'] },
    { topic: '核查规则', conclusion: '保留三条跨表单校验', evidenceRefs: ['dvp#R12', 'dvp#R13'] },
  ],
  dissents: [
    { topic: '编码字典版本', position: '应使用 MedDRA 26.1', evidenceRefs: ['sop#4.2'] },
  ],
};

const codeOf = (action: () => void): string => {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof PlatformError);
    return error.code;
  }
  throw new Error('expected PlatformError');
};

test('SCN-09: 结论缺总述/议题/证据引用即拒绝，异议缺失单独成条', () => {
  const parsed = parseConsultConclusion(conclusion);
  assert.equal(parsed.conclusions.length, 2);
  assert.equal(parsed.dissents.length, 1);
  assert.equal(codeOf(() => parseConsultConclusion({ ...conclusion, summary: ' ' })), 'CONSULT_CONCLUSION_INVALID');
  assert.equal(codeOf(() => parseConsultConclusion({ ...conclusion, conclusions: [] })), 'CONSULT_CONCLUSION_INVALID');
  assert.equal(codeOf(() => parseConsultConclusion({
    ...conclusion,
    conclusions: [{ topic: 't', conclusion: 'c', evidenceRefs: [] }],
  })), 'CONSULT_CONCLUSION_INVALID');
  assert.equal(codeOf(() => parseConsultConclusion({
    ...conclusion,
    conclusions: [{ topic: 't', conclusion: 'c', evidenceRefs: ['ok', ' '] }],
  })), 'CONSULT_CONCLUSION_INVALID');
  assert.equal(codeOf(() => parseConsultConclusion({ summary: 's', conclusions: conclusion.conclusions })), 'CONSULT_CONCLUSION_INVALID');
  assert.deepEqual(parseConsultConclusion({ ...conclusion, dissents: [] }).dissents, []);
});

test('SCN-09: 服务登记会诊结论——非法整条拒绝零写入，合法落库可覆写并留审计', async () => {
  const root = await mkdtemp(join(tmpdir(), 'b2-scn09-'));
  const service = new PlatformControlService(
    join(root, 'control.sqlite'),
    new NoopExecutor(),
    undefined,
    { requireArtifacts: false },
  );
  try {
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-B2', appId: 'listing', appVersion: '1.0.0', title: '会诊' },
      operator,
    );
    const run = service.createWorkRun(work.workId, { goal: '三份专家意见' }, operator);
    assert.equal(codeOf(() => service.recordConsultConclusion(run.runId, {
      ...conclusion,
      conclusions: [{ topic: 't', conclusion: 'c', evidenceRefs: [] }],
    }, operator)), 'CONSULT_CONCLUSION_INVALID');
    assert.equal(consultConclusionOf(service.database, run.runId), undefined);
    const recorded = service.recordConsultConclusion(run.runId, conclusion, operator);
    assert.equal(recorded.conclusion.conclusions.length, 2);
    assert.ok(service.audit(0, 100, operator).items.some((item) => item.action === 'CONSULT_CONCLUSION_RECORDED'));
    const read = service.consultConclusion(run.runId, operator);
    assert.equal(read?.conclusion.dissents[0]?.position, '应使用 MedDRA 26.1');
    // 覆写：第二次登记替换同 Run 的结论，不新增行。
    service.recordConsultConclusion(run.runId, { ...conclusion, summary: '复核后结论不变' }, operator);
    const rows = service.database.prepare('SELECT COUNT(*) AS n FROM consult_conclusions WHERE run_id=?').get(run.runId);
    assert.equal(Number(rows?.n), 1);
    assert.equal(service.consultConclusion(run.runId, operator)?.conclusion.summary, '复核后结论不变');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
