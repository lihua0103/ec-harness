import test from 'node:test';
import assert from 'node:assert/strict';
import {
  proposeDefectPattern,
  verifyCandidate,
  precheckListFor,
  type VerifiedDefectPattern,
} from '../src/review/defect-pattern.js';
import { PlatformError } from '../src/registry.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const propose = (findingKey: string, sourceRunId: string, ownerRoleId = 'role-data-manager') =>
  proposeDefectPattern({
    findingKey,
    kind: 'issue',
    summary: '受试者 01 年龄越界',
    ownerRoleId,
    sourceRunId,
  });

const acceptAs = (candidate: ReturnType<typeof propose>, verifierRoleId: string, at: string) =>
  verifyCandidate(candidate, { verifierRoleId, accepted: true, note: '复核成立', at }) as VerifiedDefectPattern;

test('同样输入得到稳定的候选 ID，不同来源得到不同 ID', () => {
  const first = propose('AE.S01', 'run-1');
  const second = propose('AE.S01', 'run-1');
  assert.equal(first.status, 'CANDIDATE');
  assert.equal(first.id, second.id);
  assert.notEqual(propose('AE.S01', 'run-2').id, first.id);
  assert.notEqual(propose('LB.S07', 'run-1').id, first.id);
});

test('发现键或责任岗位为空即拒绝提名', () => {
  assert.throws(() => propose('', 'run-1'), isPlatformError('DEFECT_PATTERN_INPUT_INVALID'));
  assert.throws(() => propose('AE.S01', 'run-1', ''), isPlatformError('DEFECT_PATTERN_INPUT_INVALID'));
});

test('验证人岗位与责任岗位相同即拒绝（自证无效）', () => {
  const candidate = propose('AE.S01', 'run-1', 'role-data-manager');
  assert.throws(
    () =>
      verifyCandidate(candidate, {
        verifierRoleId: 'role-data-manager',
        accepted: true,
        note: '已复核',
        at: '2026-12-09T08:00:00.000Z',
      }),
    isPlatformError('DEFECT_PATTERN_SELF_VERIFIED'),
  );
});

test('备注为空即拒绝验证', () => {
  const candidate = propose('AE.S01', 'run-1');
  assert.throws(
    () =>
      verifyCandidate(candidate, {
        verifierRoleId: 'role-qa-lead',
        accepted: true,
        note: '   ',
        at: '2026-12-09T08:00:00.000Z',
      }),
    isPlatformError('DEFECT_PATTERN_NOTE_REQUIRED'),
  );
});

test('验证通过后进入责任岗位预检清单且不出现在其他岗位，按接受时间升序', () => {
  const early = acceptAs(propose('AE.S01', 'run-1', 'role-data-manager'), 'role-qa-lead', '2026-12-09T09:00:00.000Z');
  const late = acceptAs(propose('LB.S07', 'run-2', 'role-data-manager'), 'role-qa-lead', '2026-12-09T10:00:00.000Z');
  const list = precheckListFor([late, early], 'role-data-manager');
  assert.deepEqual(
    list.map((item) => item.findingKey),
    ['AE.S01', 'LB.S07'],
  );
  assert.equal(list[0].patternId, early.id);
  assert.equal(list[0].acceptedAt, '2026-12-09T09:00:00.000Z');
  assert.deepEqual(precheckListFor([early, late], 'role-qa-lead'), []);
});

test('被拒后无清单条目：类型上传不进来，运行时也排除', () => {
  const candidate = propose('AE.S01', 'run-1', 'role-data-manager');
  const rejected = verifyCandidate(candidate, {
    verifierRoleId: 'role-qa-lead',
    accepted: false,
    note: '孤例，不构成模式',
    at: '2026-12-09T09:00:00.000Z',
  });
  assert.equal(rejected.status, 'REJECTED');
  // @ts-expect-error 被拒条目在类型上无法进入预检清单
  assert.deepEqual(precheckListFor([rejected], 'role-data-manager'), []);
  // 即便绕过类型强行传入，运行时兜底同样排除。
  const smuggled = rejected as unknown as VerifiedDefectPattern;
  assert.deepEqual(precheckListFor([smuggled], 'role-data-manager'), []);
});

test('端到端：一条 QC 发现经提议与验证进入后续 Run 责任岗位的预检清单', () => {
  // 前一 Run 的 QC 发现被提名为缺陷模式候选。
  const candidate = proposeDefectPattern({
    findingKey: 'LB.S07',
    kind: 'issue',
    summary: '受试者 07 缺基线',
    ownerRoleId: 'role-data-manager',
    sourceRunId: 'run-001',
  });
  // 独立岗位验证通过。
  const verified = acceptAs(candidate, 'role-qa-lead', '2026-12-09T10:00:00.000Z');
  assert.equal(verified.status, 'VERIFIED');
  // 后续 Run（run-002）开工前，责任岗位拉取自己的预检清单，能看到这条经验回流。
  const laterRunPrecheck = precheckListFor([verified], 'role-data-manager');
  assert.equal(laterRunPrecheck.length, 1);
  assert.deepEqual(laterRunPrecheck[0], {
    patternId: candidate.id,
    findingKey: 'LB.S07',
    kind: 'issue',
    summary: '受试者 07 缺基线',
    sourceRunId: 'run-001',
    acceptedAt: '2026-12-09T10:00:00.000Z',
  });
});
