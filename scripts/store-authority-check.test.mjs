// store-authority-check 自测：合成登记表的通过/失败路径、未决如实上报、布局校验，
// 以及对真实登记表跑一次（当前 authority/writable 留空 → 不通过且有 PENDING，
// 这是如实反映「已登记，未收口」的现状，不是缺陷）。写法参考 scripts/plan-ledger.test.mjs。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRegistry, checkLayout } from './lib/store-authority-rules.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');

const CLASSES = [
  { class: 'control', writerResponsibility: '控制面进程写控制库', architecture: '01:635' },
  { class: 'knowledge', writerResponsibility: '知识服务是知识数据唯一写者', architecture: '01:635' },
  { class: 'plugin-local', writerResponsibility: '插件自管，不在本需求范围', architecture: '' },
];

const makeStore = (overrides = {}) => ({
  id: 's',
  class: 'control',
  file: 's.sqlite',
  pathPattern: '<home>/s.sqlite',
  pathSource: ['a.ts:1'],
  openedBy: ['某进程 可写'],
  writerProcess: '某进程',
  lock: 'WAL',
  recovery: 'backup-cli restore',
  authority: false,
  writable: false,
  failover: false,
  status: 'canonical-name',
  notes: '',
  ...overrides,
});

/** 合成的合格登记表：两类各一份权威且可写、一份不可写副本，插件自管一份。 */
function baseRegistry() {
  return {
    schema: 'dsh.store-authorities/1',
    environment: 'development',
    requirement: { id: 'STG-10', acceptance: '每一服务恰有一个可写权威，控制与知识保有不同写者职责；副本不具备生产写入权或故障兜底资格' },
    classes: CLASSES,
    stores: [
      makeStore({ id: 'control-a', file: 'control.sqlite', authority: true, writable: true }),
      makeStore({ id: 'control-b', file: 'workbench.sqlite' }),
      makeStore({ id: 'knowledge-a', class: 'knowledge', file: 'knowledge.sqlite', authority: true, writable: true }),
      makeStore({ id: 'knowledge-b', class: 'knowledge', file: 'k-deploy.sqlite' }),
      makeStore({ id: 'tasks', class: 'plugin-local', file: 'tasks.sqlite' }),
    ],
    pendingDecisions: [],
  };
}

test('合格登记表：两类各一份权威且可写、副本不可写 → 校验通过', () => {
  const r = checkRegistry(baseRegistry());
  const bad = r.findings.filter((f) => f.level !== 'PASS').map((f) => `${f.rule}:${f.message}`).join('\n');
  assert.equal(r.ok, true, `应为通过，实际未决/失败：\n${bad}`);
  assert.ok(r.findings.length >= 6);
});

test('同一类两份权威 → R2 失败', () => {
  const reg = baseRegistry();
  reg.stores[1].authority = true; // control-b 也设为权威
  const r = checkRegistry(reg);
  assert.equal(r.ok, false);
  const f = r.findings.find((x) => x.rule === 'R2' && x.level === 'FAIL' && x.message.startsWith('control'));
  assert.ok(f, `应有 R2 FAIL：${JSON.stringify(r.findings)}`);
  assert.ok(f.message.includes('2 份'), f.message);
});

test('副本 writable=true → R3 失败', () => {
  const reg = baseRegistry();
  reg.stores[1].writable = true; // control-b 是非权威（authority=false）却可写
  const r = checkRegistry(reg);
  assert.equal(r.ok, false);
  const f = r.findings.find((x) => x.rule === 'R3' && x.level === 'FAIL' && x.message.includes('control-b'));
  assert.ok(f, `应有 R3 FAIL：${JSON.stringify(r.findings)}`);
});

test('authority/writable 留空 → R5 逐份列未决且整次不通过', () => {
  const reg = baseRegistry();
  reg.stores[0].authority = null;
  reg.stores[2].writable = null;
  const r = checkRegistry(reg);
  assert.equal(r.ok, false);
  const pending = r.findings.filter((x) => x.rule === 'R5' && x.level === 'PENDING');
  assert.equal(pending.length, 2, `应逐份列出两份未决：${JSON.stringify(r.findings)}`);
  assert.ok(pending.some((x) => x.message.includes('control-a')));
  assert.ok(pending.some((x) => x.message.includes('knowledge-a')));
});

test('布局：服务指向权威库 → 通过；指向非权威库或未登记文件 → 失败', () => {
  const reg = baseRegistry();
  const good = checkLayout(reg, {
    services: [
      { name: 'control-service', storePath: 'D:/somewhere/control.sqlite' },
      { name: 'knowledge-service', storePath: 'D:/somewhere/knowledge.sqlite' },
    ],
    storeFiles: ['D:/somewhere/control.sqlite', 'D:/elsewhere/workbench.sqlite', 'D:/x/tasks.sqlite'],
  });
  assert.equal(good.ok, true, `布局应通过：${JSON.stringify(good.findings)}`);

  const badService = checkLayout(reg, {
    services: [{ name: 'control-service', storePath: 'D:/somewhere/workbench.sqlite' }],
    storeFiles: [],
  });
  assert.equal(badService.ok, false);
  assert.ok(badService.findings.some((f) => f.rule === 'L1' && f.level === 'FAIL' && f.message.includes('workbench.sqlite')),
    JSON.stringify(badService.findings));

  const badFile = checkLayout(reg, {
    services: [],
    storeFiles: ['D:/somewhere/mystery.sqlite'],
  });
  assert.equal(badFile.ok, false);
  assert.ok(badFile.findings.some((f) => f.rule === 'L2' && f.level === 'FAIL' && f.message.includes('未登记的库文件')),
    JSON.stringify(badFile.findings));
});

test('真实登记表：当前有未决项 → 不通过且存在 PENDING（如实反映现状）', () => {
  const raw = JSON.parse(readFileSync(join(ROOT, 'evidence', 'wp-02', 'store-authorities.json'), 'utf8'));
  const r = checkRegistry(raw);
  assert.equal(r.ok, false, '当前登记表 authority/writable 留空，应当不通过');
  const pending = r.findings.filter((f) => f.level === 'PENDING');
  assert.ok(pending.length > 0, '应存在 PENDING');
  assert.ok(pending.some((f) => f.rule === 'R5'), '应包含 R5 的逐份未决清单');
});
