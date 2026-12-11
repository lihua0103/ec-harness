// signoff-rules 自测：代理/生成者主体签署一律判 invalid；开发签署只在 synthetic 夹具 + 登记账号下承认
// （且不构成等级证据）；具名主体签署须齐 stage/evidence_ref、levels 合法；decision/票号/日期/缺字段反例。
// 另对真实需求台账（evidence/wp-03/requirements-ledger.json）断言 signoff.class 口径只有 machine|signed。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { countsAsLevelEvidence, evaluateSignoff, LEVELS, readSignoffFile } from './signoff-rules.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..', '..');

const DEV_SIGNERS = { 'H04-03': 'dev:qa' };

/** 合成的合规具名签署：其余用例按需覆盖个别字段。 */
const makeSignoff = (overrides = {}) => ({
  decision: 'ACCEPTED',
  signer: '张三',
  role: 'QA_LEAD',
  scope: 'H07-01 Qᴮ 级证据复核',
  date: '2026-12-08',
  ticket: 'H07-01',
  stage: 'qa',
  evidence_ref: 'evidence/H07-01/qc-run.log',
  levels: ['Qᴮ'],
  ...overrides,
});

/** evaluateSignoff 的便捷调用：默认票号 H07-01、synthetic 夹具。 */
const evalFor = (signoff, overrides = {}) => evaluateSignoff(signoff, { ticketId: 'H07-01', fixture: 'synthetic', devSigners: {}, ...overrides });

test('LEVELS 与等级口径逐字一致（T/Qᴮ/Pᴬ）', () => {
  assert.deepEqual(LEVELS, ['T', 'Qᴮ', 'Pᴬ']);
});

test('生成者/代理主体签署一律判 invalid：agent:/bot:/model: 前缀与 assistant/ai 裸名', () => {
  for (const signer of ['agent:x', 'bot:x', 'model:x', 'assistant', 'ai', 'Agent:opus', 'AI']) {
    const result = evalFor(makeSignoff({ signer }));
    assert.equal(result.state, 'invalid', `signer=${signer} 应判 invalid`);
    assert.match(result.problems[0], /生成者\/自动化主体/);
  }
});

test('开发签署：synthetic 夹具 + stage=development + 登记账号 → development', () => {
  const result = evalFor(
    makeSignoff({ signer: 'dev:qa', role: 'DEV_QA', stage: 'development', ticket: 'H04-03' }),
    { ticketId: 'H04-03', devSigners: DEV_SIGNERS },
  );
  assert.equal(result.state, 'development');
  assert.equal(result.signoff.signer, 'dev:qa');
});

test('开发签署反例：夹具不是 synthetic → invalid', () => {
  const result = evaluateSignoff(
    makeSignoff({ signer: 'dev:qa', stage: 'development', ticket: 'H04-03' }),
    { ticketId: 'H04-03', fixture: 'enterprise', devSigners: DEV_SIGNERS },
  );
  assert.equal(result.state, 'invalid');
  assert.match(result.problems[0], /不能用于 enterprise 环境/);
});

test('开发签署反例：账号不等于登记的开发账号 → invalid', () => {
  const result = evalFor(
    makeSignoff({ signer: 'dev:ops', stage: 'development', ticket: 'H04-03' }),
    { ticketId: 'H04-03', devSigners: DEV_SIGNERS },
  );
  assert.equal(result.state, 'invalid');
  assert.match(result.problems[0], /须由 dev:qa/);
});

test('开发签署反例：dev: 账号但缺 stage=development → invalid', () => {
  const result = evalFor(
    makeSignoff({ signer: 'dev:qa', ticket: 'H04-03' }),
    { ticketId: 'H04-03', devSigners: DEV_SIGNERS },
  );
  assert.equal(result.state, 'invalid');
});

test('具名主体签署反例：缺 stage 或缺 evidence_ref → invalid', () => {
  const noStage = evalFor(makeSignoff({ stage: undefined }));
  assert.equal(noStage.state, 'invalid');
  assert.match(noStage.problems[0], /缺 stage/);
  const noRef = evalFor(makeSignoff({ evidence_ref: '  ' }));
  assert.equal(noRef.state, 'invalid');
  assert.match(noRef.problems.find((p) => p.includes('evidence_ref')), /缺 evidence_ref/);
});

test('具名主体签署反例：levels 含非法值或为空数组 → invalid', () => {
  for (const levels of [['T', 'E'], [], 'T']) {
    const result = evalFor(makeSignoff({ levels }));
    assert.equal(result.state, 'invalid', `levels=${JSON.stringify(levels)} 应判 invalid`);
    assert.match(result.problems[0], /levels 须为 T\/Qᴮ\/Pᴬ/);
  }
});

test('具名主体签署正例：齐备且 levels 省略（可选）→ real', () => {
  const withLevels = evalFor(makeSignoff({}));
  assert.equal(withLevels.state, 'real');
  const withoutLevels = evalFor(makeSignoff({ levels: undefined }));
  assert.equal(withoutLevels.state, 'real');
});

test('签署决定不是 ACCEPTED → invalid', () => {
  const result = evalFor(makeSignoff({ decision: 'REJECTED' }));
  assert.equal(result.state, 'invalid');
  assert.match(result.problems[0], /未接受/);
});

test('票号不一致 → invalid', () => {
  const result = evalFor(makeSignoff({ ticket: 'H07-02' }));
  assert.equal(result.state, 'invalid');
  assert.match(result.problems[0], /≠ H07-01/);
});

test('日期非法 → invalid：格式不对或不是真实日期', () => {
  for (const date of ['2026/12/08', 'not-a-date', '2026-13-99']) {
    const result = evalFor(makeSignoff({ date }));
    assert.equal(result.state, 'invalid', `date=${date} 应判 invalid`);
    assert.match(result.problems[0], /签署日期格式非法/);
  }
});

test('必填字段缺失或空白 → invalid', () => {
  for (const key of ['decision', 'signer', 'role', 'scope', 'date']) {
    const result = evalFor(makeSignoff({ [key]: '  ' }));
    assert.equal(result.state, 'invalid', `字段 ${key} 为空白应判 invalid`);
    assert.match(result.problems[0], /缺字段/);
  }
});

test('签署记录不是对象（数组/null）→ invalid', () => {
  assert.equal(evalFor([]).state, 'invalid');
  assert.equal(evalFor(null).state, 'invalid');
});

test('countsAsLevelEvidence：development 不计等级证据，real 计入', () => {
  assert.equal(countsAsLevelEvidence('development', 'T'), false);
  assert.equal(countsAsLevelEvidence('development', 'Qᴮ'), false);
  assert.equal(countsAsLevelEvidence('real', 'T'), true);
  assert.equal(countsAsLevelEvidence('real', 'Pᴬ'), true);
  assert.equal(countsAsLevelEvidence('invalid', 'T'), false);
  assert.equal(countsAsLevelEvidence('absent', 'T'), false);
});

test('模拟签署：stage=simulation 或 signer 以 simulation:/sim: 开头 → simulation（永不 real）', () => {
  const byStage = evalFor(makeSignoff({ stage: 'simulation', signer: 'simulation:qa-lead-zhang', levels: ['T'] }));
  assert.equal(byStage.state, 'simulation');
  const byPrefix = evalFor(makeSignoff({ signer: 'simulation:it-ops-li' }));
  assert.equal(byPrefix.state, 'simulation');
  const byShortPrefix = evalFor(makeSignoff({ signer: 'sim:release-owner-wang' }));
  assert.equal(byShortPrefix.state, 'simulation');
});

test('模拟签署不构成等级证据；具名非模拟签署仍判 real（守卫只拦 simulation）', () => {
  const sim = evalFor(makeSignoff({ stage: 'simulation', signer: 'simulation:legal-chen', levels: ['T'] }));
  assert.equal(countsAsLevelEvidence(sim.state, 'T'), false);
  const real = evalFor(makeSignoff({ stage: 'acceptance', signer: 'zhang.san', levels: ['T'] }));
  assert.equal(real.state, 'real');
  assert.equal(countsAsLevelEvidence(real.state, 'T'), true);
});

test('readSignoffFile：无记录返回 absent，坏 JSON 返回 invalid，好记录走规则', () => {
  const absent = readSignoffFile(join(ROOT, 'evidence'), 'NO-SUCH-TICKET', { fixture: 'synthetic', devSigners: {} });
  assert.equal(absent.state, 'absent');
  const dir = mkdtempSync(join(tmpdir(), 'signoff-rules-'));
  try {
    const ticketDir = join(dir, 'H99-99');
    mkdirSync(ticketDir, { recursive: true });
    writeFileSync(join(ticketDir, 'signoff.json'), '{not json', 'utf8');
    const bad = readSignoffFile(dir, 'H99-99', {});
    assert.equal(bad.state, 'invalid');
    assert.match(bad.problems[0], /无法解析/);
    writeFileSync(join(ticketDir, 'signoff.json'), JSON.stringify(makeSignoff({ ticket: 'H99-99' })), 'utf8');
    const good = readSignoffFile(dir, 'H99-99', {});
    assert.equal(good.state, 'real');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('真实需求台账：208 项的 signoff.class 只会是 machine 或 signed，且合计 208', () => {
  const ledger = JSON.parse(readFileSync(join(ROOT, 'evidence', 'wp-03', 'requirements-ledger.json'), 'utf8'));
  assert.equal(ledger.slots.length, 208);
  const counts = { machine: 0, signed: 0 };
  for (const slot of ledger.slots) {
    assert.ok(slot.id, '每项需求都有 id');
    const klass = slot.signoff?.class;
    assert.ok(klass === 'machine' || klass === 'signed', `slot ${slot.id} 的 signoff.class=${klass} 越界`);
    counts[klass] += 1;
  }
  assert.equal(counts.machine + counts.signed, 208);
});
