// 临床管线校验合同测试：仅依据 clinical-check 契约编写，覆盖正向、并行顺序、自审/错人、
// 跳步、跨版本、失败后返工、证据重复、错误不回显与完整 CLI。
// 运行：node --test .agents/skills/dsh-delivery/scripts/clinical-check.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkClinical } from './clinical-check.mjs';

const CLI = fileURLToPath(new URL('./clinical-check.mjs', import.meta.url));
const RUN = 'R1';
const READY = { state: 'READY_FOR_HUMAN_REVIEW' };
const PROGRESS = 'IN_PROGRESS';
const INVALID = { state: 'INVALID' };
// 一岗一人：产品 A1（ac/answer/product）、架构 A2（arch/archCheck）、测试 A3（cases/caseCheck/eval）、
// 开发 A4（feasible/build）、交付总控 A5（review）
const ACTORS = {
  ac: 'A1', arch: 'A2', cases: 'A3', answer: 'A1', archCheck: 'A2', caseCheck: 'A3',
  feasible: 'A4', build: 'A4', review: 'A5', eval: 'A3', product: 'A1',
};
const PIPE = Object.keys(ACTORS);
const THROUGH_REVIEW = PIPE.slice(0, 9);
const TILL_BUILD = PIPE.slice(0, 8);
let evSeq = 0;
const ev = (id, revision = 1, actor = ACTORS[id], status = 'PASS') =>
  ({ id, revision, actor, status, evidence: `E${++evSeq}` });
const section = (ids, revision, statusFor = {}) =>
  ids.map((id) => ev(id, revision, ACTORS[id], statusFor[id] ?? 'PASS'));
const runCli = (input) => spawnSync(process.execPath, [CLI], { input: JSON.stringify(input), encoding: 'utf8' });
const runCliRaw = (input) => spawnSync(process.execPath, [CLI], { input, encoding: 'utf8' });
const rejects = (input) => assert.throws(() => checkClinical(input));
const substitute = (events, id, patch) => events.map((e) => (e.id === id ? { ...e, ...patch } : e));

test('正向全管线：纯校验 complete，CLI 退出 0 且仅输出 READY_FOR_HUMAN_REVIEW', () => {
  const input = { run: RUN, revision: 1, events: section(PIPE, 1) };
  assert.deepEqual(checkClinical(input), { complete: true, missing: [] });
  const cli = runCli(input);
  assert.equal(cli.status, 0, `stderr: ${cli.stderr}`);
  assert.deepEqual(JSON.parse(cli.stdout), READY);
  assert.equal(cli.stderr, '');
});

test('并行顺序：cases 先于 arch、caseCheck 先于 archCheck 均可接受并走到 READY', () => {
  const order = ['ac', 'cases', 'arch', 'answer', 'caseCheck', 'archCheck', 'feasible', 'build', 'review', 'eval', 'product'];
  const events = section(order, 1);
  assert.deepEqual(checkClinical({ run: RUN, revision: 1, events }), { complete: true, missing: [] });
});

test('同人自审与错人：开发兼 review、build 换人、跨版本换 ac 人均拒绝', () => {
  const full = section(PIPE, 1);
  rejects({ run: RUN, revision: 1, events: substitute(full, 'review', { actor: 'A4' }) });
  rejects({ run: RUN, revision: 1, events: substitute(full, 'build', { actor: 'A6' }) });
  rejects({ run: RUN, revision: 1, events: substitute(full, 'eval', { actor: 'A7' }) });
  const v2 = section(PIPE, 2);
  rejects({ run: RUN, revision: 2, events: [...full, ...substitute(v2, 'ac', { actor: 'A7' })] });
});

test('跳步与失败续跑：不从 ac 起步、依赖未收齐、同版重复节点、FAIL/BLOCKED 后继续放行均拒绝', () => {
  rejects({ run: RUN, revision: 1, events: section(['ac', 'ac'], 1) }); // 同版同节点同人、新 E 仍拒
  rejects({ run: RUN, revision: 1, events: section(['arch'], 1) });
  rejects({ run: RUN, revision: 1, events: section(['ac', 'answer'], 1) });
  rejects({ run: RUN, revision: 1, events: section(['ac', 'feasible'], 1) });
  rejects({ run: RUN, revision: 1, events: [...section(THROUGH_REVIEW, 1, { review: 'FAIL' }), ev('eval')] });
  rejects({ run: RUN, revision: 1, events: section(THROUGH_REVIEW, 1, { build: 'BLOCKED' }) });
});

test('跨版本：失败后 revision+1 从 ac 全量重做可 READY；跳号、未从 ac 起步、顶层 revision 不符拒绝', () => {
  const failV1 = section(THROUGH_REVIEW, 1, { review: 'FAIL' });
  const v2 = section(PIPE, 2);
  assert.deepEqual(checkClinical({ run: RUN, revision: 2, events: [...failV1, ...v2] }), { complete: true, missing: [] });
  const blockedV1 = section(TILL_BUILD, 1, { build: 'BLOCKED' });
  assert.deepEqual(checkClinical({ run: RUN, revision: 2, events: [...blockedV1, ...section(PIPE, 2)] }), { complete: true, missing: [] });
  rejects({ run: RUN, revision: 3, events: [...failV1, ...section(PIPE, 3)] });
  rejects({ run: RUN, revision: 2, events: [...failV1, ev('arch', 2)] });
  rejects({ run: RUN, revision: 1, events: [...failV1, ...v2] });
  rejects({ run: RUN, revision: 2, events: failV1 });
});

test('证据编号全历史唯一：同版本重复与跨版本复用旧 E 均拒绝', () => {
  const full = section(PIPE, 1);
  rejects({ run: RUN, revision: 1, events: full.map((e, i) => (i === 2 ? { ...e, evidence: full[0].evidence } : e)) });
  const v1 = section(PIPE, 1);
  const v2 = section(PIPE, 2);
  rejects({ run: RUN, revision: 2, events: [...v1, ...v2.map((e, i) => (i === 0 ? { ...e, evidence: v1[0].evidence } : e))] });
});

test('输入与事件形状：多余/缺失键、非完成状态、非法 actor/evidence/revision 一律拒绝', () => {
  rejects(null);
  rejects([]);
  rejects({ run: RUN, revision: 1 });
  rejects({ run: 'X1', revision: 1, events: [] });
  rejects({ run: RUN, revision: 0, events: [] });
  rejects({ run: RUN, revision: 1, events: [], extra: 1 });
  rejects({ run: RUN, revision: 1, events: [{ id: 'ac', revision: 1, actor: 'A1', status: 'START' }] });
  rejects({ run: RUN, revision: 1, events: [{ id: 'ac', revision: 1, actor: 'A1', status: 'REOPEN', evidence: 'E1' }] });
  rejects({ run: RUN, revision: 1, events: [{ id: 'nope', revision: 1, actor: 'A1', status: 'PASS', evidence: 'E1' }] });
  rejects({ run: RUN, revision: 1, events: [{ id: 'ac', revision: 1, actor: 'main', status: 'PASS', evidence: 'E1' }] });
  rejects({ run: RUN, revision: 1, events: [{ id: 'ac', revision: 1, actor: 'A1', status: 'PASS', evidence: 'E0' }] });
  rejects({ run: RUN, revision: 1, events: [{ id: 'ac', revision: 1, actor: 'A1', status: 'PASS', evidence: 'E1', attempt: 'R1/ac/1' }] });
  rejects({ run: RUN, revision: 1, events: [{ id: 'ac', actor: 'A1', status: 'PASS', evidence: 'E1' }] });
  // 原始值/小数版本/数组协变/版本回退/空 events 版本不符
  rejects({ run: RUN, revision: 1, events: ['x'] });
  rejects({ run: RUN, revision: 1.5, events: [] });
  rejects({ run: RUN, revision: 1, events: [{ id: 'ac', revision: 1.5, actor: 'A1', status: 'PASS', evidence: 'E1' }] });
  rejects({ run: RUN, revision: 1, events: [{ id: ['ac'], revision: 1, actor: 'A1', status: 'PASS', evidence: 'E1' }] });
  rejects({ run: RUN, revision: 1, events: [{ id: 'ac', revision: 1, actor: ['A1'], status: 'PASS', evidence: 'E1' }] });
  rejects({ run: RUN, revision: 1, events: [{ id: 'ac', revision: 1, actor: 'A1', status: 'PASS', evidence: ['E1'] }] });
  rejects({ run: RUN, revision: 2, events: [] });
  rejects({ run: RUN, revision: 1, events: [ev('ac', 1), ev('ac', 2), ev('arch', 1)] });
});

test('完整 CLI：缺步给 IN_PROGRESS+缺阶段 id，非法 JSON/事件给 INVALID，非 0 退出且不回显哨兵', () => {
  const partial = runCli({ run: RUN, revision: 1, events: section(THROUGH_REVIEW, 1) });
  assert.equal(partial.status, 1, `stderr: ${partial.stderr}`);
  assert.deepEqual(JSON.parse(partial.stdout), { state: PROGRESS, missing: ['eval', 'product'] });

  const empty = runCli({ run: RUN, revision: 1, events: [] });
  assert.equal(empty.status, 1);
  const emptyOut = JSON.parse(empty.stdout);
  assert.equal(emptyOut.state, PROGRESS);
  assert.equal(emptyOut.missing.length, PIPE.length);

  const SENT = 'SENTINEL-CLINICAL-LEAK-9e2a';
  const badJson = runCliRaw(`{"run":"${RUN}","revision":1,"note":"${SENT}"`);
  assert.notEqual(badJson.status, 0);
  assert.deepEqual(JSON.parse(badJson.stdout), INVALID);
  assert.equal(badJson.stderr, '');
  assert.ok(!badJson.stdout.includes(SENT), '错误输出不应回显哨兵');

  const badEvent = runCli({ run: RUN, revision: 1, events: [{ id: SENT, revision: 1, actor: 'A1', status: 'PASS', evidence: 'E1' }] });
  assert.notEqual(badEvent.status, 0);
  assert.deepEqual(JSON.parse(badEvent.stdout), INVALID);
  assert.ok(!badEvent.stdout.includes(SENT) && !badEvent.stderr.includes(SENT), '错误输出不应回显哨兵');
});
