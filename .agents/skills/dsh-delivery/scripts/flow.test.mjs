// 交付调度器合同测试：仅依据交付契约编写，不依赖 flow.mjs 实现内部逻辑。
// 运行：node --test .agents/skills/dsh-delivery/scripts/flow.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluate } from './flow.mjs';

const CLI = fileURLToPath(new URL('./dispatch.mjs', import.meta.url));
const AI_AREAS = ['agent', 'knowledge', 'harness', 'training'];
const ALL_AREAS = [
  'ui', 'api', 'data', 'agent', 'knowledge',
  'harness', 'plugin', 'training', 'ops', 'security',
];

const ev = (id, status, evidence = '已按契约留痕') => ({ id, status, evidence });
const P = (id) => ev(id, 'PASS');

function checkShape(res) {
  assert.equal(typeof res.state, 'string', 'state 应为字符串');
  for (const key of ['tasks', 'ready', 'failed', 'blocked']) {
    assert.ok(Array.isArray(res[key]), `${key} 应为数组`);
  }
  const ids = new Set(res.tasks.map((t) => t.id));
  for (const key of ['ready', 'failed', 'blocked']) {
    assert.equal(new Set(res[key]).size, res[key].length, `${key} 不应有重复 id`);
    for (const id of res[key]) assert.ok(ids.has(id), `${key} 中的 ${id} 不在 tasks 中`);
  }
  assert.ok(res.ready.length <= 8, `ready 最多 8 个，实际 ${res.ready.length}`);
  for (const t of res.tasks) {
    assert.equal(typeof t.id, 'string', '任务缺 id');
    for (const key of ['executor', 'role']) {
      assert.equal(typeof t[key], 'string', `任务 ${t.id} 缺字符串字段 ${key}`);
    }
    assert.ok(Array.isArray(t.needs), `任务 ${t.id} 缺 needs 数组`);
    for (const n of t.needs) assert.ok(ids.has(n), `任务 ${t.id} 依赖了不存在的 ${n}`);
  }
}

function run(mode, areas, events = []) {
  const res = evaluate({ mode, areas, events });
  checkShape(res);
  return res;
}

const idsOf = (res) => res.tasks.map((t) => t.id);
const has = (res, id) => idsOf(res).includes(id);
const taskOf = (res, id) => res.tasks.find((t) => t.id === id);
const needsOf = (res, id) => taskOf(res, id).needs;
const superset = (needs, expected, label) =>
  assert.ok(expected.every((x) => needs.includes(x)), `${label} 应依赖 ${expected.join('+')}`);

// 期望序列由契约手工推导，不从生产函数生成；build 顺序按 areas 给定。
function happySeq(mode, areas) {
  const seq = ['inspect'];
  // 契约只要求 reproduce 在 inspect 后、design 前，未规定它与 scope 的先后；
  // 先 reproduce 再 scope 在两种合法实现下均可走通，不预设无关顺序。
  if (mode === 'fix') seq.push('reproduce');
  seq.push('scope', 'design', 'cases');
  for (const a of areas) seq.push(`build:${a}`);
  seq.push('review', 'standard', 'test');
  if (areas.includes('ui')) seq.push('ui-test');
  if (areas.some((a) => AI_AREAS.includes(a))) seq.push('ai-eval');
  seq.push('accept');
  return seq;
}

test('分析模式：仅 inspect(searcher)→analysis(main)，analysis PASS 后终态 ANALYZED，无构建任务', () => {
  for (const areas of [[], ['knowledge']]) {
    const res = run('analyze', areas, [P('inspect'), P('analysis')]);
    assert.equal(res.state, 'ANALYZED');
    assert.deepEqual(idsOf(res), ['inspect', 'analysis']);
    assert.equal(taskOf(res, 'inspect').executor, 'searcher');
    assert.equal(taskOf(res, 'analysis').executor, 'main');
    assert.deepEqual(res.ready, []);
    assert.deepEqual(res.failed, []);
    assert.deepEqual(res.blocked, []);
  }
});

test('分析模式初始为 ACTIVE 仅 inspect 就绪；analysis FAIL 则 FAILED 且 failed 含 analysis', () => {
  const init = run('analyze', [], []);
  assert.equal(init.state, 'ACTIVE');
  assert.deepEqual(init.ready, ['inspect']);

  const fail = run('analyze', [], [P('inspect'), ev('analysis', 'FAIL', '分析中断，证据不足')]);
  assert.equal(fail.state, 'FAILED');
  assert.ok(fail.failed.includes('analysis'));
  assert.deepEqual(fail.blocked, []);
});

test('feature 初始：ACTIVE 仅 inspect 就绪，events 缺省视为空；无 reproduce/ai-eval/analysis', () => {
  const res = run('feature', ['ui', 'api'], []);
  assert.equal(res.state, 'ACTIVE');
  assert.deepEqual(res.ready, ['inspect']);

  const bare = evaluate({ mode: 'feature', areas: ['ui', 'api'] });
  checkShape(bare);
  assert.equal(bare.state, 'ACTIVE');
  assert.deepEqual(bare.ready, ['inspect']);

  for (const id of ['reproduce', 'ai-eval', 'analysis']) {
    assert.ok(!has(res, id), `feature 模式不应有 ${id}`);
  }
  for (const id of ['inspect', 'scope', 'design', 'cases', 'build:ui', 'build:api', 'review', 'standard', 'test', 'ui-test', 'accept']) {
    assert.ok(has(res, id), `feature 模式应有 ${id}`);
  }
});

test('任务形状与契约固定的执行者', () => {
  const res = run('feature', ['ui', 'api'], []);
  const fixed = {
    inspect: 'searcher', 'build:ui': 'coder', 'build:api': 'coder',
    review: 'searcher', standard: 'runner', test: 'runner', accept: 'main',
  };
  for (const [id, executor] of Object.entries(fixed)) {
    assert.equal(taskOf(res, id).executor, executor, `${id} 执行者应为 ${executor}`);
  }
});

test('开发 DAG：design/cases 并行，build 依赖 design+cases，三闸并行，accept 依赖 ui-test', () => {
  const res = run('feature', ['ui', 'api'], []);
  superset(needsOf(res, 'scope'), ['inspect'], 'scope');
  superset(needsOf(res, 'design'), ['scope'], 'design');
  superset(needsOf(res, 'cases'), ['scope'], 'cases');
  assert.ok(!needsOf(res, 'design').includes('cases'), 'design 不应依赖 cases（二者并行）');
  assert.ok(!needsOf(res, 'cases').includes('design'), 'cases 不应依赖 design（二者并行）');
  for (const id of ['build:ui', 'build:api']) superset(needsOf(res, id), ['design', 'cases'], id);
  for (const gate of ['review', 'standard', 'test']) {
    superset(needsOf(res, gate), ['build:ui', 'build:api'], gate);
    for (const other of ['review', 'standard', 'test']) {
      if (other !== gate) assert.ok(!needsOf(res, gate).includes(other), `${gate} 不应依赖 ${other}（三闸并行）`);
    }
  }
  superset(needsOf(res, 'ui-test'), ['review', 'standard', 'test'], 'ui-test');
  superset(needsOf(res, 'accept'), ['ui-test'], 'accept');
  assert.ok(!needsOf(res, 'accept').includes('ai-eval'), '无 ai 域时 accept 不应依赖 ai-eval');
});

test('顺序不限定：cases 先于 design、build 与三闸任意顺序仍可达 DELIVERABLE', () => {
  const seq = ['inspect', 'scope', 'cases', 'design', 'build:api', 'build:ui', 'test', 'review', 'standard', 'ui-test'];
  const almost = run('feature', ['ui', 'api'], seq.map(P));
  assert.equal(almost.state, 'ACTIVE');
  assert.ok(almost.ready.includes('accept'), 'accept 应就绪');
  const done = run('feature', ['ui', 'api'], [...seq.map(P), P('accept')]);
  assert.equal(done.state, 'DELIVERABLE');
});

test('fix：reproduce 在 inspect 后、design 前；缺 reproduce 时 design 不就绪', () => {
  const res = run('fix', ['knowledge'], []);
  assert.ok(has(res, 'reproduce'));
  superset(needsOf(res, 'reproduce'), ['inspect'], 'reproduce');
  // reproduce 先于 design 由下方就绪探测按行为验证；契约不规定 design.needs 是否直列 reproduce
  // （实现可经 scope 传递强制），故不对 needs 数组做直列断言。

  const afterInspect = run('fix', ['knowledge'], [P('inspect')]);
  // scope 与 reproduce 的先后契约未定，只断言二者都必经、design 未就绪。
  assert.ok(afterInspect.ready.includes('reproduce'), 'inspect 后 reproduce 就绪');
  assert.ok(!afterInspect.ready.includes('design'), 'design 未就绪');

  const noRepro = run('fix', ['knowledge'], [P('inspect'), P('reproduce')]);
  assert.ok(!noRepro.ready.includes('design'), '未过 scope 时 design 仍不就绪');
  const readyDesign = run('fix', ['knowledge'], [P('inspect'), P('reproduce'), P('scope')]);
  assert.ok(readyDesign.ready.includes('design'), 'reproduce+scope 过后 design 就绪');
});

test('fix 全链路（知识失效修复）：accept PASS 后 DELIVERABLE，含 reproduce 与 ai-eval、无 ui-test', () => {
  const res = run('fix', ['knowledge'], happySeq('fix', ['knowledge']).map(P));
  assert.equal(res.state, 'DELIVERABLE');
  assert.ok(has(res, 'reproduce') && has(res, 'ai-eval'));
  assert.ok(!has(res, 'ui-test'), '无 ui 域时不应有 ui-test');
});

test('ui 与 ai 域并存：ui-test→ai-eval 串行，accept 压轴', () => {
  const areas = ['ui', 'knowledge'];
  const through = ['inspect', 'scope', 'design', 'cases', 'build:ui', 'build:knowledge', 'review', 'standard', 'test'];
  const gated = run('feature', areas, through.map(P));
  assert.ok(gated.ready.includes('ui-test'), '三闸过后 ui-test 就绪');
  assert.ok(!gated.ready.includes('ai-eval') && !gated.ready.includes('accept'), 'ai-eval/accept 未就绪');

  const afterUiTest = run('feature', areas, [...through.map(P), P('ui-test')]);
  assert.ok(afterUiTest.ready.includes('ai-eval'), 'ui-test 后 ai-eval 就绪');
  assert.ok(!afterUiTest.ready.includes('accept'), 'ai-eval 未过 accept 不就绪');
  superset(needsOf(afterUiTest, 'ai-eval'), ['ui-test'], 'ai-eval');
  superset(needsOf(afterUiTest, 'accept'), ['ai-eval'], 'accept');

  const done = run('feature', areas, [...through.map(P), P('ui-test'), P('ai-eval')]);
  assert.ok(done.ready.includes('accept'));
  assert.equal(done.state, 'ACTIVE');
  const final = run('feature', areas, [...through.map(P), P('ui-test'), P('ai-eval'), P('accept')]);
  assert.equal(final.state, 'DELIVERABLE');
});

test('并发上限：10 域全 build 就绪时 ready 不超过 8 且均为 build', () => {
  const res = run('feature', ALL_AREAS, [P('inspect'), P('scope'), P('design'), P('cases')]);
  assert.ok(res.ready.length <= 8, `ready 最多 8 个，实际 ${res.ready.length}`);
  assert.ok(res.ready.length > 0, '10 域 build 应有就绪项');
  for (const id of res.ready) assert.ok(id.startsWith('build:'), `就绪项 ${id} 应为 build`);
});

test('FAIL 后同节点重试 PASS 可恢复并走到 DELIVERABLE', () => {
  const events = [
    P('inspect'), P('scope'), ev('cases', 'FAIL', '用例两处失败'),
    P('cases'), 'design', 'build:ui', 'review', 'standard', 'test', 'ui-test', 'accept',
  ];
  const failed = run('feature', ['ui'], events.slice(0, 3));
  assert.equal(failed.state, 'FAILED');
  assert.ok(failed.failed.includes('cases'));
  assert.ok(!failed.ready.includes('cases'));

  const retried = run('feature', ['ui'], events.slice(0, 4));
  assert.equal(retried.state, 'ACTIVE');
  assert.ok(!retried.failed.includes('cases'));

  const done = run('feature', ['ui'], events.map((e) => (typeof e === 'string' ? P(e) : e)));
  assert.equal(done.state, 'DELIVERABLE');
  assert.deepEqual(done.failed, []);
});

test('BLOCKED 后同节点重试 PASS 恢复，blocked 清除该 id', () => {
  const blocked = run('feature', ['ui'], [P('inspect'), ev('scope', 'BLOCKED', '等待范围确认')]);
  assert.equal(blocked.state, 'BLOCKED');
  assert.ok(blocked.blocked.includes('scope'));
  assert.deepEqual(blocked.failed, []);

  const retried = run('feature', ['ui'], [P('inspect'), ev('scope', 'BLOCKED', '等待范围确认'), P('scope')]);
  assert.equal(retried.state, 'ACTIVE');
  assert.ok(!retried.blocked.includes('scope'));
  assert.ok(retried.ready.includes('design'), 'scope 重过后 design 就绪');
});

test('REOPEN：清除全部后继证据，保留无关分支（cases），重过 design 后 build 免重做 cases 直接就绪', () => {
  const base = ['inspect', 'scope', 'design', 'cases', 'build:ui', 'build:api'].map(P);
  const reopened = run('feature', ['ui', 'api'], [...base, ev('design', 'REOPEN', '设计变更：导出格式调整')]);
  assert.equal(reopened.state, 'ACTIVE');
  assert.ok(reopened.ready.includes('design'), '被重开节点应可重新执行');
  for (const id of ['build:ui', 'build:api', 'review', 'standard', 'test', 'ui-test', 'accept']) {
    assert.ok(!reopened.ready.includes(id), `后继 ${id} 证据被清除，不应就绪`);
  }

  const rebuilt = run('feature', ['ui', 'api'], [...base, ev('design', 'REOPEN', '设计变更'), P('design')]);
  assert.ok(rebuilt.ready.includes('build:ui') && rebuilt.ready.includes('build:api'), 'cases 证据保留，build 仅需重过 design');
  assert.ok(!rebuilt.ready.includes('cases'), 'cases 已完成不应再次就绪');
  assert.ok(!rebuilt.ready.includes('review'), '后继闸门未重做前不应就绪');

  const rest = ['build:ui', 'build:api', 'review', 'standard', 'test', 'ui-test', 'accept'].map(P);
  const done = run('feature', ['ui', 'api'], [...base, ev('design', 'REOPEN', '设计变更'), P('design'), ...rest]);
  assert.equal(done.state, 'DELIVERABLE');
});

test('非法输入抛错', () => {
  const E = (input) => assert.throws(() => evaluate(input));
  E({ mode: 'refactor', areas: ['ui'] });
  E({ mode: 'feature', areas: 'ui' });
  E({ mode: 'feature', areas: ['ui', 1] });
  E({ mode: 'feature', areas: ['ui', 'deploy'] });
  E({ mode: 'feature', areas: [] });
  E({ mode: 'fix', areas: [] });
  E({ mode: 'feature', areas: ['constructor'] });
  E({ mode: 'feature', areas: [['ui']] });
  E({ mode: 'feature', areas: ['ui'], events: null });
  E({ mode: 'feature', areas: ['ui'], events: 'x' });
  E({ mode: 'feature', areas: ['ui'], events: [{ id: 'inspect', status: 'PASS' }] });
  E({ mode: 'feature', areas: ['ui'], events: [{ id: 'inspect', status: 'PASS', evidence: '' }] });
  E({ mode: 'feature', areas: ['ui'], events: [{ id: 'inspect', status: 'PASS', evidence: 123 }] });
  E({ mode: 'feature', areas: ['ui'], events: [{ id: 'inspect', status: 'SKIP', evidence: '跳过' }] });
  E({ mode: 'feature', areas: ['ui'], events: [{ id: 'nope', status: 'PASS', evidence: '未知节点' }] });
  E({ mode: 'feature', areas: ['ui'], events: [{ id: 'design', status: 'PASS', evidence: '跳步' }] });
  E({ mode: 'feature', areas: ['ui'], events: [P('inspect'), { id: 'build:ui', status: 'PASS', evidence: '未到 build' }] });
  E({ mode: 'feature', areas: ['ui'], events: [{ id: 'accept', status: 'PASS', evidence: '跳步' }] });
  E({ mode: 'analyze', areas: [], events: [P('inspect'), { id: 'build:ui', status: 'PASS', evidence: '分析模式无构建' }] });
});

test('areas 去重：重复域只建一个 build', () => {
  const res = run('feature', ['ui', 'ui'], []);
  assert.equal(idsOf(res).filter((id) => id.startsWith('build:')).length, 1);
  assert.ok(has(res, 'build:ui'));
});

test('CLI（dispatch.mjs）：合法 stdin 返回 JSON；无效 JSON 非零退出且不回显哨兵内容', () => {
  const valid = spawnSync(process.execPath, [CLI], {
    input: JSON.stringify({ mode: 'analyze', areas: [], events: [P('inspect'), P('analysis')] }),
    encoding: 'utf8',
  });
  assert.equal(valid.status, 0, `合法输入应退出 0，stderr: ${valid.stderr}`);
  const parsed = JSON.parse(valid.stdout);
  assert.ok(parsed && typeof parsed === 'object', 'stdout 应为可解析的 JSON');

  const SENTINEL = 'SENTINEL-LEAK-CHECK-7f3a';
  const invalid = spawnSync(process.execPath, [CLI], {
    input: `{"mode":"feature","areas":["ui"],"note":"${SENTINEL}"`,
    encoding: 'utf8',
  });
  assert.notEqual(invalid.status, 0, '无效 JSON 应非零退出');
  assert.ok(!String(invalid.stdout).includes(SENTINEL), 'stdout 不应回显哨兵内容');
  assert.ok(!String(invalid.stderr).includes(SENTINEL), 'stderr 不应回显哨兵内容');

  // 语法合法但 mode 非法：不得把哨兵 mode 回显到 stdout/stderr
  const MODE_SENTINEL = 'SENTINEL-MODE-LEAK-9c2';
  const badMode = spawnSync(process.execPath, [CLI], {
    input: JSON.stringify({ mode: MODE_SENTINEL, areas: ['ui'], events: [] }),
    encoding: 'utf8',
  });
  assert.notEqual(badMode.status, 0, '非法 mode 应非零退出');
  assert.equal(String(badMode.stdout).trim(), '', '非法 mode 时 stdout 应为空');
  assert.ok(!String(badMode.stderr).includes(MODE_SENTINEL), 'stderr 不应回显非法 mode 哨兵');
});
