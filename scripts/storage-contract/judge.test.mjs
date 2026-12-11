// storage-contract 判定器自测：直接测 judgeAdapter 的十一条判定规则（合成数据，无 IO）。
// 不是业务验收。规则原文见 lib/judge.mjs 头注释；参考结果与 GAP 登记用对象/Set 夹具模拟。
import test from 'node:test';
import assert from 'node:assert/strict';
import { judgeAdapter } from './lib/judge.mjs';

const CONTRACT_LIST = [
  { id: 'T-CON', category: '约束', requirement: 'STG-02', target: 't-con' },
  { id: 'T-IDEM', category: '幂等', requirement: 'STG-02', target: 't-idem' },
  { id: 'T-OOO', category: '乱序', requirement: 'STG-02', target: 't-ooo' },
  { id: 'T-CONC', category: '并发', requirement: 'STG-02', target: 't-conc' },
];
const REGISTERED_GAPS = new Set(['T-IDEM']);
const REFERENCE_ALL_PASS = { 'T-CON': 'PASS', 'T-IDEM': 'PASS', 'T-OOO': 'PASS', 'T-CONC': 'PASS' };

/** 合成一条适配器回执。 */
const raw = (id, status, observed = '') => ({ id, status, observed, evidence: 'evidence' });
/** 合成一组覆盖全部合同、全部指定状态的回执。 */
const rawAll = (statuses) => CONTRACT_LIST.map((contract) => raw(contract.id, statuses[contract.id] ?? 'PASS'));
/** 合成一组运行器 NOT_RUN 占位行（executed=false 时 run-adapter.mjs 交来的形状）。 */
const synthNotRun = () => CONTRACT_LIST.map((contract) => ({
  id: contract.id, category: contract.category, requirement: contract.requirement, target: contract.target,
  status: 'NOT_RUN', observed: '适配器尚未接入', evidence: '运行器按规则合成（未启动适配器）', synthetic: true,
}));
/** 跑判定器的便捷入口。 */
const judge = ({ contractList = CONTRACT_LIST, adapterRows, executed = true, crashNote, reference = null, gaps = REGISTERED_GAPS } = {}) =>
  judgeAdapter({ domain: 'control', contractList, adapterRows, executed, crashNote, reference, registeredGapIds: gaps });
const rowOf = (rows, id) => rows.find((row) => row.id === id);
const statuses = (rows) => Object.fromEntries(rows.map((row) => [row.id, row.status]));

test('参考与现状都是 PASS：终态 PASS，无参考结果需更新提示', () => {
  const { rows, hints } = judge({ adapterRows: rawAll({}), reference: REFERENCE_ALL_PASS });
  assert.deepEqual(statuses(rows), { 'T-CON': 'PASS', 'T-IDEM': 'PASS', 'T-OOO': 'PASS', 'T-CONC': 'PASS' });
  assert.deepEqual(hints, []);
});

test('参考 PASS 现在 GAP（GAP 已登记）：FAIL，note 写明参考为 PASS', () => {
  const { rows } = judge({ adapterRows: rawAll({ 'T-IDEM': 'GAP' }), reference: REFERENCE_ALL_PASS });
  const row = rowOf(rows, 'T-IDEM');
  assert.equal(row.status, 'FAIL');
  assert.equal(row.note, '参考为 PASS，现为 GAP');
});

test('GAP 未登记：FAIL，note 指明 gaps 文件', () => {
  const { rows } = judge({ adapterRows: rawAll({ 'T-OOO': 'GAP' }), gaps: new Set() });
  const row = rowOf(rows, 'T-OOO');
  assert.equal(row.status, 'FAIL');
  assert.equal(row.note, 'GAP 未登记');
});

test('GAP 已登记且参考一致：终态 GAP', () => {
  const { rows } = judge({ adapterRows: rawAll({ 'T-IDEM': 'GAP' }), reference: { ...REFERENCE_ALL_PASS, 'T-IDEM': 'GAP' } });
  assert.equal(rowOf(rows, 'T-IDEM').status, 'GAP');
});

test('参考 GAP 现在 PASS：终态 PASS，note 与 hints 提示参考结果需更新', () => {
  const { rows, hints } = judge({
    adapterRows: rawAll({ 'T-IDEM': 'PASS' }),
    reference: { ...REFERENCE_ALL_PASS, 'T-IDEM': 'GAP' },
  });
  const row = rowOf(rows, 'T-IDEM');
  assert.equal(row.status, 'PASS');
  assert.match(row.note ?? '', /参考结果需更新/);
  assert.ok(hints.includes('参考结果需更新'));
});

test('适配器回 ERROR：FAIL，note 携带 observed 摘要', () => {
  const { rows } = judge({ adapterRows: rawAll({ 'T-OOO': 'ERROR', ...{} }), reference: REFERENCE_ALL_PASS, gaps: new Set(['T-OOO']) });
  const row = rowOf(rows, 'T-OOO');
  assert.equal(row.status, 'FAIL');
  assert.match(row.note ?? '', /适配器探针 ERROR/);
});

test('回执缺一条合同：缺的那条 FAIL，其余不受影响', () => {
  const adapterRows = rawAll({}).filter((row) => row.id !== 'T-CONC');
  const { rows } = judge({ adapterRows, reference: REFERENCE_ALL_PASS });
  assert.equal(rowOf(rows, 'T-CONC').status, 'FAIL');
  assert.equal(rowOf(rows, 'T-CONC').note, '缺少结果');
  assert.equal(rowOf(rows, 'T-CON').status, 'PASS');
});

test('回执带清单外 id：附加一条 FAIL，不掩盖其余判定', () => {
  const adapterRows = [...rawAll({}), raw('T-GHOST', 'PASS')];
  const { rows } = judge({ adapterRows, reference: REFERENCE_ALL_PASS });
  assert.equal(rowOf(rows, 'T-GHOST').status, 'FAIL');
  assert.equal(rowOf(rows, 'T-GHOST').note, '结果 id 不在合同清单');
  assert.equal(rowOf(rows, 'T-CON').status, 'PASS');
});

test('非法状态（NOT_RUN/拼错/缺字段）：一律 FAIL，note 写 非法状态 <值>', () => {
  const adapterRows = [raw('T-CON', 'NOT_RUN'), raw('T-IDEM', 'pass'), { id: 'T-OOO', observed: '', evidence: '' }];
  const { rows } = judge({ adapterRows, reference: REFERENCE_ALL_PASS, gaps: new Set() });
  assert.equal(rowOf(rows, 'T-CON').status, 'FAIL');
  assert.equal(rowOf(rows, 'T-CON').note, '非法状态 NOT_RUN');
  assert.equal(rowOf(rows, 'T-IDEM').status, 'FAIL');
  assert.equal(rowOf(rows, 'T-IDEM').note, '非法状态 pass');
  assert.equal(rowOf(rows, 'T-OOO').status, 'FAIL');
  assert.equal(rowOf(rows, 'T-OOO').note, '非法状态 undefined');
});

test('合成 NOT_RUN 且已有参考结果：整组 FAIL，防止已冻结适配器静默退回', () => {
  const { rows, hints } = judge({ adapterRows: synthNotRun(), executed: false, reference: REFERENCE_ALL_PASS });
  for (const row of rows) {
    assert.equal(row.status, 'FAIL');
    assert.equal(row.note, '已建立参考结果的适配器不能退回 NOT_RUN');
  }
  assert.deepEqual(hints, []);
});

test('合成 NOT_RUN 且无参考结果（PG 等未接入适配器）：保持 NOT_RUN', () => {
  const { rows, hints } = judge({ adapterRows: synthNotRun(), executed: false, reference: null });
  for (const row of rows) assert.equal(row.status, 'NOT_RUN');
  assert.ok(hints.includes('尚未建立参考结果'));
});

test('适配器崩溃（executed=false 且无行）：清单内全部 FAIL 缺少结果', () => {
  const { rows } = judge({ adapterRows: [], executed: false, crashNote: '退出码 1', reference: REFERENCE_ALL_PASS });
  for (const row of rows) {
    assert.equal(row.status, 'FAIL');
    assert.equal(row.note, '缺少结果');
  }
  assert.match(rowOf(rows, 'T-CON').observed, /退出码 1/);
});

test('合同清单缺失：无参考时原样透传，有参考时合成行判 FAIL', () => {
  const passthrough = judge({ contractList: null, adapterRows: synthNotRun(), executed: false, reference: null });
  for (const row of passthrough.rows) assert.equal(row.status, 'NOT_RUN');
  const guarded = judge({ contractList: null, adapterRows: synthNotRun(), executed: false, reference: REFERENCE_ALL_PASS });
  for (const row of guarded.rows) {
    assert.equal(row.status, 'FAIL');
    assert.equal(row.note, '已建立参考结果的适配器不能退回 NOT_RUN');
  }
});
