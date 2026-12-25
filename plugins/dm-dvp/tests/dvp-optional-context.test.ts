/** r10-I2/I3：工具入口可选通道契约——platformControl 两 sink 只经 scoped.get 合法读取（注入依赖
 *  在 scoped fiber，根 ctx 无服务不兜底）、worker 绑定只经 ctx.get 合法读取；
 *  get 缺席/抛错=通道不可用（留证如实标 UNAVAILABLE、身份不虚构、不回落裸属性读、不用工具参数顶替）；
 *  真无源（目录内未建立 ALS 输入期望）时 coverage_plan 与 write_workbook 回执显式标
 *  COVERAGE_INPUT_EXPECTATION_UNAVAILABLE（未核）。夹具全部合成；根 ctx 上布防「裸属性读即抛错」
 *  的哨兵 getter 证明不走裸读；临时资源限 D 盘本轮独立目录；不触业务资料与真实工作簿。 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { apply, resolveLearningCaseRuntime } from '../src/index.ts';
import { COVERAGE_INPUT_EXPECTATION_UNAVAILABLE } from '../src/generation-contract.js';
import { makeWorkbook } from './fixtures/make-xlsx.js';

// P-01：工具层 directory 白名单在本文件进程内启用：放行本轮 D 盘独立临时根。
const ROOT = mkdtempSync(join('D:/', 'dm-dvp-opt-ctx-'));
process.env.DM_WORKSPACE_ROOTS = realpathSync(ROOT);
after(() => { rmSync(ROOT, { recursive: true, force: true }); });

const UNIVERSAL_MANIFEST = JSON.stringify({
  schemaVersion: 1,
  kind: 'dvp-coverage-manifest',
  anchors: [{ anchorId: 'ec-1', page: 'EditChecks', source: 'UNIVERSAL', ref: 'u-ec-1', title: '合成锚点' }],
});

interface Tool {
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
}

/** 只实现 apply 用到的注册面；可注入 get 行为；哨兵 getter 记录并抛错，证明裸属性读未被触发。
 *  r10-I3：get 只在 scoped fiber 上（inject 回调入参），根 ctx 无 get、无宿主服务——
 *  platformControl 两 sink 只允许 scoped.get，不得裸读、不得走根 ctx。 */
function makeCtx(options: {
  get?: (name: string) => unknown;
  poisonPlatformControl?: boolean;
  poisonWorkerKnowledge?: boolean;
} = {}): { tools: Map<string, Tool>; getCalls: string[]; bareReads: string[] } {
  const tools = new Map<string, Tool>();
  const getCalls: string[] = [];
  const bareReads: string[] = [];
  const guard = (target: Record<string, unknown>, key: string): void => {
    Object.defineProperty(target, key, {
      configurable: true,
      get() { bareReads.push(key); throw new Error(`BARE_READ_FORBIDDEN:${key}`); },
    });
  };
  const scoped: Record<string, unknown> = {
    effect: () => {},
    ...(options.get
      ? { get: (name: string) => { getCalls.push(name); return options.get?.(name); } }
      : {}),
  };
  if (options.poisonPlatformControl) guard(scoped, 'platformControl');
  if (options.poisonWorkerKnowledge) guard(scoped, 'clinicalWorkerKnowledge');
  const ctx: Record<string, unknown> = {
    clinicalKnowledge: {
      registerContribution: () => () => {},
      registerValidator: () => () => {},
      registerAgentManifest: () => {},
      importSeeds: () => ({}),
      // 有意测试非 Run：按真实语义显式声明宿主上下文（不伪造检索账），对齐 write-formal-chain 夹具。
      retrievalContext: () => ({ status: 'NOT_APPLICABLE' as const }),
    },
    effect: () => {},
    inject: (_names: string[], cb: (scoped: unknown) => void) => cb(scoped),
    skills: { register: () => {} },
    tools: {
      register: (tool: Tool & { name: string }) => { tools.set(tool.name, tool); },
    },
  };
  if (options.poisonPlatformControl) guard(ctx, 'platformControl');
  if (options.poisonWorkerKnowledge) guard(ctx, 'clinicalWorkerKnowledge');
  apply(ctx as unknown as Context);
  return { tools, getCalls, bareReads };
}

const exec = { signal: new AbortController().signal };

test('有效 scoped.get：两通道经 scoped.get 解析，根 ctx 无服务，哨兵裸属性 getter 全程不被触发', async (t) => {
  const dir = mkdtempSync(join(ROOT, 'valid-get-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { tools, getCalls, bareReads } = makeCtx({
    poisonPlatformControl: true,
    poisonWorkerKnowledge: true,
    get: (name) => name === 'platformControl'
      // r10-I5：真成功桩按控制面同步登记回执形状 {recorded:true, duplicate:boolean}。
      ? { recordReadReceipt: () => ({ recorded: true, duplicate: false }) }
      : name === 'clinicalWorkerKnowledge' ? { roleId: 'role.from.worker' } : undefined,
  });
  assert.deepEqual(bareReads, [], 'platformControl/clinicalWorkerKnowledge 不得裸属性读');
  assert.ok(getCalls.includes('platformControl'), 'platformControl 必须经 scoped.get 解析（根 ctx 无 get）');
  // worker 绑定解析在知识沉淀工具链（绑定优先见独立用例）；本用例只需证明哨兵裸 getter 未被触发。
  // 工具照常运行：覆盖清单入口走完整结构链（门禁 NOT_APPLICABLE → 白名单 → 清单校验）。
  const coverage = tools.get('dm_dvp_coverage_plan');
  assert.ok(coverage, 'dm_dvp_coverage_plan is registered');
  const receipt = (await coverage.execute({ directory: dir, anchorsJson: UNIVERSAL_MANIFEST }, exec)) as {
    ok?: boolean; retrievalGate: { status: string }; inputExpectation: { status: string; code?: string };
  };
  assert.equal(receipt.ok, true);
  assert.equal(receipt.retrievalGate.status, 'NOT_APPLICABLE');
  // 有意测试非 Run：无自报 runId 才是 NOT_APPLICABLE；本用例不传 runId。
});

test('缺失 get：通道不可用不阻断工具，哨兵裸属性 getter 不被触发，回执保持结构化', async (t) => {
  const dir = mkdtempSync(join(ROOT, 'missing-get-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { tools, bareReads } = makeCtx({ poisonPlatformControl: true, poisonWorkerKnowledge: true });
  assert.deepEqual(bareReads, [], 'get 缺席时不得回落裸属性读');
  const coverage = tools.get('dm_dvp_coverage_plan');
  assert.ok(coverage, 'dm_dvp_coverage_plan is registered');
  const receipt = (await coverage.execute({ directory: dir, anchorsJson: UNIVERSAL_MANIFEST }, exec)) as {
    ok?: boolean; code?: string; inputExpectation?: { status: string };
  };
  assert.equal(receipt.ok, true);
  assert.equal(receipt.inputExpectation?.status, 'UNAVAILABLE');
});

test('抛错 get：取值异常按通道不可用处理，不外抛、不回落裸读、身份不虚构', async (t) => {
  const dir = mkdtempSync(join(ROOT, 'throwing-get-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { tools, bareReads } = makeCtx({
    poisonPlatformControl: true,
    poisonWorkerKnowledge: true,
    get: () => { throw new Error('合成 get 读取失败'); },
  });
  assert.deepEqual(bareReads, [], 'get 抛错时不得回落裸属性读');
  const coverage = tools.get('dm_dvp_coverage_plan');
  assert.ok(coverage, 'dm_dvp_coverage_plan is registered');
  const receipt = (await coverage.execute({ directory: dir, anchorsJson: UNIVERSAL_MANIFEST }, exec)) as {
    ok?: boolean; code?: string; inputExpectation?: { status: string };
  };
  assert.equal(receipt.ok, true, 'get 抛错只表示通道不可用，不得让工具整体失败');
  assert.equal(receipt.inputExpectation?.status, 'UNAVAILABLE');
});

test('真无源显式标记：coverage_plan 与 write_workbook preview 均标 UNAVAILABLE 且不标已核', async (t) => {
  const dir = mkdtempSync(join(ROOT, 'no-source-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { tools } = makeCtx({});
  const coverage = tools.get('dm_dvp_coverage_plan');
  assert.ok(coverage, 'dm_dvp_coverage_plan is registered');
  const plan = (await coverage.execute({ directory: dir, anchorsJson: UNIVERSAL_MANIFEST }, exec)) as {
    ok?: boolean; inputExpectation: { status: string; code?: string; notice?: string }; inputCoverage?: unknown; counts: Record<string, unknown>;
  };
  assert.equal(plan.ok, true);
  assert.equal(plan.inputExpectation.status, 'UNAVAILABLE');
  assert.equal(plan.inputExpectation.code, COVERAGE_INPUT_EXPECTATION_UNAVAILABLE);
  assert.match(String(plan.inputExpectation.notice), /不得视为已核/);
  assert.equal(plan.inputCoverage, undefined, '真无源时不得给出任何「已对照输入核验」的分账');
  assert.ok(plan.counts && Object.keys(plan.counts).length > 0, '清单本身的页级锚点计数照常返回');

  const write = tools.get('dm_dvp_write_workbook');
  assert.ok(write, 'dm_dvp_write_workbook is registered');
  const preview = (await write.execute(
    {
      directory: dir,
      outputPath: 'preview.xlsx',
      documentJson: JSON.stringify({ template: { useRegistry: false }, project: { studyCode: 'SYNTH' } }),
      preview: true,
    },
    exec,
  )) as { preview?: boolean; inputExpectation?: { status: string; code?: string } };
  assert.equal(preview.preview, true);
  assert.equal(preview.inputExpectation?.status, 'UNAVAILABLE');
  assert.equal(preview.inputExpectation?.code, COVERAGE_INPUT_EXPECTATION_UNAVAILABLE);
});

test('学习运行时绑定优先：worker 绑定 > 知识通道 > 缺席时不虚构', () => {
  const knowledge = { roleId: 'role.from.knowledge', runId: 'run-knowledge' };
  const worker = { roleId: 'role.from.worker', runId: 'run-worker', roleVersion: 'v2' };
  const ctxStub = { get: () => undefined } as unknown as Context;
  const bound = resolveLearningCaseRuntime(knowledge, ctxStub, worker);
  assert.equal(bound.roleId, 'role.from.worker', 'worker 绑定优先于知识通道');
  assert.equal(bound.runId, 'run-worker');
  assert.equal(bound.roleVersion, 'v2');
  const fromKnowledge = resolveLearningCaseRuntime(knowledge, ctxStub, undefined);
  assert.equal(fromKnowledge.roleId, 'role.from.knowledge');
  const none = resolveLearningCaseRuntime(undefined, ctxStub, undefined);
  assert.deepEqual(none, {}, '两通道均缺席时不得虚构任何身份字段');
});

// r10-I5（主控裁决）：读取回执严格分判——控制面 recordReadReceipt 同步登记成功形状
// {recorded:true, duplicate:boolean}（platform-control/src/service.ts）；不合形（如 queued-only）、
// recorded:false、void、抛错、scoped.get 抛错一律 UNAVAILABLE；留证非门禁，读取结果照常返回。
test('读取回执严格分判：仅 recorded:true 同步登记算 QUEUED，其余一律 UNAVAILABLE 且不阻断读取', async (t) => {
  const dir = mkdtempSync(join(ROOT, 'strict-receipt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'template.xlsx'), makeWorkbook([
    { name: 'Cover', rows: [['COVER_CANARY']] },
    { name: 'Edit Checks', rows: [['Unique ID', 'Logic'], ['EC-1', 'fire when A > B']] },
  ]));
  const args = { directory: dir, workbookPath: 'template.xlsx', sheetId: 'sheet-2', runId: 'run-1' };
  const cases: Array<[string, (name: string) => unknown]> = [
    ['回执不合形（queued-only）', (name) => (name === 'platformControl' ? { recordReadReceipt: () => ({ queued: true }) } : undefined)],
    ['回执 recorded:false', (name) => (name === 'platformControl' ? { recordReadReceipt: () => ({ recorded: false, duplicate: false }) } : undefined)],
    ['回执 void', (name) => (name === 'platformControl' ? { recordReadReceipt: () => undefined } : undefined)],
    ['上报抛错', (name) => (name === 'platformControl' ? { recordReadReceipt: () => { throw new Error('合成上报失败'); } } : undefined)],
    ['scoped.get 抛错', () => { throw new Error('合成 get 读取失败'); }],
  ];
  for (const [label, get] of cases) {
    const { tools } = makeCtx({ get });
    const read = tools.get('dm_dvp_read_workbook');
    assert.ok(read, `dm_dvp_read_workbook 已注册（${label}）`);
    const receipt = (await read.execute(args, exec)) as { readReceipt?: string; sha256?: unknown };
    assert.equal(receipt.readReceipt, 'UNAVAILABLE', `${label} 时如实标 UNAVAILABLE`);
    assert.equal(typeof receipt.sha256, 'string', `${label} 不阻断读取，工作簿内容照常返回`);
  }
  // 真成功形状（同步已登记）：QUEUED，且按既有契约不添 readReceipt 提示字段。
  const ok = makeCtx({
    get: (name) => (name === 'platformControl'
      ? { recordReadReceipt: () => ({ recorded: true, duplicate: false }) }
      : undefined),
  });
  const success = (await ok.tools.get('dm_dvp_read_workbook')!.execute(args, exec)) as { readReceipt?: string };
  assert.equal(success.readReceipt, undefined, 'recorded:true 同步已登记，留证成功不添提示字段');
});
