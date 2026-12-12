// signoff-template 自测：按票生成的模板必须是 PENDING/未签署形态（signer、date 为 null），
// 规则校验只能判「未签署」而不能判 real；--list 列出 6 张已登记 T 角色的票；--out 不得指向 signoff.json。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTemplate, TICKET_ROLES } from './signoff-template.mjs';
import { countsAsLevelEvidence, evaluateSignoff } from './lib/signoff-rules.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(here, 'signoff-template.mjs');
const T_TICKETS = Object.keys(TICKET_ROLES).filter((ticket) => TICKET_ROLES[ticket].T);

const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

const makeTmp = () => mkdtempSync(join(tmpdir(), 'signoff-template-'));

test('--list 列出 6 张已登记 T 角色的票与角色，退出码 0', () => {
  const result = run('--list');
  assert.equal(result.status, 0, result.stderr);
  const rows = result.stdout.trim().split('\n').map((line) => line.split('\t'));
  assert.equal(rows.length, 6);
  assert.deepEqual(rows.map(([ticket, level, role]) => [ticket, level, role]), [
    ['H04-03', 'T', 'QA_LEAD'],
    ['H05-01', 'T', 'RELEASE_OWNER'],
    ['H05-02', 'T', 'AUDIENCE_APPROVER'],
    ['H06-02', 'T', 'ARCHITECT_OR_SECURITY'],
    ['H06-03', 'T', 'LEGAL_OR_SUPPLY_CHAIN'],
    ['H07-02', 'T', 'PILOT_OWNER'],
  ]);
  assert.equal(T_TICKETS.length, 6);
});

test('6 张票生成的模板字段齐全：decision=PENDING、signer/date=null、levels 含 T、role 与票一致', () => {
  for (const ticket of T_TICKETS) {
    const template = buildTemplate({ ticket, stage: 'enterprise', scope: '范围占位' });
    assert.deepEqual(Object.keys(template), ['decision', 'ticket', 'stage', 'role', 'scope', 'date', 'signer', 'evidence_ref', 'levels']);
    assert.equal(template.decision, 'PENDING');
    assert.equal(template.ticket, ticket);
    assert.equal(template.stage, 'enterprise');
    assert.equal(template.signer, null);
    assert.equal(template.date, null);
    assert.equal(template.role, TICKET_ROLES[ticket].T);
    assert.ok(Array.isArray(template.levels) && template.levels.includes('T'), `${ticket} 的 levels 应含 T`);
    assert.equal(template.evidence_ref, `evidence/${ticket.toLowerCase()}/`);
  }
});

test('H07-02 同时要求 T 与 Pᴬ；H07-01 只有 Qᴮ', () => {
  assert.deepEqual(buildTemplate({ ticket: 'H07-02', stage: 'pilot', scope: '试点' }).levels, ['T', 'Pᴬ']);
  const h0701 = buildTemplate({ ticket: 'H07-01', stage: 'qa', scope: 'QC' });
  assert.deepEqual(h0701.levels, ['Qᴮ']);
  assert.equal(h0701.role, 'BUSINESS_QC');
});

test('未登记 T 角色的票回落 IT_OPS（与 Harness 一致）', () => {
  const template = buildTemplate({ ticket: 'H03-01', stage: 'enterprise', scope: '宿主隔离' });
  assert.equal(template.role, 'IT_OPS');
  assert.deepEqual(template.levels, ['T']);
});

test('规则校验判为「未签署」而非真实签署', () => {
  for (const ticket of T_TICKETS) {
    const template = buildTemplate({ ticket, stage: 'qa', scope: '范围' });
    const result = evaluateSignoff(template, { ticketId: ticket, fixture: 'enterprise', devSigners: {} });
    assert.equal(result.state, 'invalid', `${ticket} 的待签模板不得判为 ${result.state}`);
    // 模板的 signer/date 为 null，先命中「缺字段」；decision 仍为 PENDING，两条都表示未签署。
    assert.match(result.problems.join('；'), /签名不可为空|未接受/);
    assert.equal(countsAsLevelEvidence(result.state, 'T'), false);
  }
});

test('CLI 生成文件：内容与 buildTemplate 一致，且不写成 signoff.json', () => {
  const dir = makeTmp();
  try {
    const out = join(dir, 'h05-02', 'signoff.template.json');
    const result = run('--ticket', 'H05-02', '--stage', 'enterprise', '--scope', '组织受众审批与观测窗口', '--out', out);
    assert.equal(result.status, 0, result.stderr);
    const written = JSON.parse(readFileSync(out, 'utf8'));
    assert.deepEqual(written, buildTemplate({ ticket: 'H05-02', stage: 'enterprise', scope: '组织受众审批与观测窗口' }));
    assert.match(result.stdout, /decision=PENDING/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('参数防线：--out 指向 signoff.json 或票号格式非法 → 退出码 2 且不写文件', () => {
  const dir = makeTmp();
  try {
    const guarded = join(dir, 'signoff.json');
    const rejected = run('--ticket', 'H05-02', '--stage', 'enterprise', '--scope', 'x', '--out', guarded);
    assert.equal(rejected.status, 2);
    assert.match(rejected.stderr, /不得写成 signoff\.json/);
    assert.equal(existsSync(guarded), false);

    const badTicket = run('--ticket', 'h05-02', '--stage', 'enterprise', '--scope', 'x', '--out', join(dir, 't.json'));
    assert.equal(badTicket.status, 2);
    assert.match(badTicket.stderr, /票号格式非法/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
