// KNW-03：Work 基线记录来源与高置信 EDC 声明。校验版本自增、投影一致/被改拒绝、
// 权威 EDC 不因角色自报改变、未知 EDC 只走获准通配、改文件/默认指针不影响绑定、多角色上下文分别查回。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore } from '../src/store.ts';
import {
  recordWorkBaseline,
  getWorkBaseline,
  listWorkBaselineBindings,
  resolveRoleBinding,
  verifyProjectionIntegrity,
  resolveEdcAuthority,
  WorkBaselineError,
} from '../src/baseline/work-baseline.ts';

const withDb = (body) => {
  const dir = mkdtempSync(join(tmpdir(), 'pk-work-baseline-'));
  const path = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(path);
  try {
    const db = new DatabaseSync(path, { allowExtension: false });
    try {
      return body(db);
    } finally {
      db.close();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
};

const bindings = () => [
  { roleId: 'clinical.dm', bindingRef: 'bind:dm-1', context: { role: 'clinical.dm', scenario: 'S1' } },
  { roleId: 'clinical.ma', bindingRef: 'bind:ma-1', context: { role: 'clinical.ma', scenario: 'S1' } },
];

const base = (over = {}) => ({
  workId: 'work-1',
  sourceRunId: 'run-1',
  edcDeclaration: 'EDC-A',
  bindings: bindings(),
  createdAt: '2026-12-11T00:00:00.000Z',
  ...over,
});

const projectionOf = (db, workId, version) => {
  const baseline = getWorkBaseline(db, workId, version);
  const rows = listWorkBaselineBindings(db, workId, version);
  return {
    workId: baseline.workId,
    baselineVersion: baseline.baselineVersion,
    sourceRunId: baseline.sourceRunId,
    edcDeclaration: baseline.edcDeclaration,
    bindings: rows.map((row) => ({ roleId: row.roleId, bindingRef: row.bindingRef, contextDigest: row.contextDigest })),
  };
};

test('登记可查且同一 Work 的版本自增，旧版本保留', () => {
  withDb((db) => {
    const first = recordWorkBaseline(db, base());
    const second = recordWorkBaseline(db, base({ sourceRunId: 'run-2' }));
    assert.equal(first.baselineVersion, 1);
    assert.equal(second.baselineVersion, 2);
    assert.equal(getWorkBaseline(db, 'work-1').baselineVersion, 2);
    assert.equal(getWorkBaseline(db, 'work-1', 1).sourceRunId, 'run-1');
    assert.equal(getWorkBaseline(db, 'work-1', 2).sourceRunId, 'run-2');
  });
});

test('投影与库内基线一致时通过校验', () => {
  withDb((db) => {
    const recorded = recordWorkBaseline(db, base());
    const projection = projectionOf(db, 'work-1');
    assert.deepEqual(verifyProjectionIntegrity(db, projection), { ok: true });
    assert.equal(recorded.projectionDigest.length, 64);
  });
});

test('投影被改动（EDC 或绑定摘要）时拒绝，返回 PROJECTION_MISMATCH', () => {
  withDb((db) => {
    recordWorkBaseline(db, base());
    const projection = projectionOf(db, 'work-1');
    const tampered = { ...projection, edcDeclaration: 'EDC-Z' };
    const result = verifyProjectionIntegrity(db, tampered);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'PROJECTION_MISMATCH');

    const changedBinding = {
      ...projection,
      bindings: projection.bindings.map((binding) => (
        binding.roleId === 'clinical.dm' ? { ...binding, bindingRef: 'bind:evil' } : binding
      )),
    };
    const bindingResult = verifyProjectionIntegrity(db, changedBinding);
    assert.equal(bindingResult.ok, false);
    assert.equal(bindingResult.code, 'PROJECTION_MISMATCH');

    const missing = verifyProjectionIntegrity(db, { ...projection, baselineVersion: 99 });
    assert.equal(missing.code, 'PROJECTION_MISMATCH');
  });
});

test('权威 EDC 只来自库内基线，角色自报的 EDC 不改变绑定', () => {
  withDb((db) => {
    recordWorkBaseline(db, base({ edcDeclaration: 'EDC-A' }));
    const honest = resolveEdcAuthority(db, 'work-1', 'EDC-A');
    assert.deepEqual(
      { edc: honest.edc, wildcard: honest.wildcard, source: honest.source },
      { edc: 'EDC-A', wildcard: false, source: 'BASELINE' },
    );
    // 角色自报一个不同 EDC：权威仍是 EDC-A，且该自报值只走获准通配。
    const selfReported = resolveEdcAuthority(db, 'work-1', 'EDC-B');
    assert.equal(selfReported.edc, 'EDC-A');
    assert.equal(selfReported.requestedEdc, 'EDC-B');
    assert.equal(selfReported.wildcard, true);
    // 自报也不能清掉权威声明。
    assert.equal(resolveEdcAuthority(db, 'work-1').edc, 'EDC-A');
  });
});

test('未知 EDC 只走获准通配，无高置信声明时同样通配', () => {
  withDb((db) => {
    recordWorkBaseline(db, base({ edcDeclaration: 'EDC-A' }));
    const unknown = resolveEdcAuthority(db, 'work-1', 'EDC-UNKNOWN');
    assert.equal(unknown.edc, 'EDC-A');
    assert.equal(unknown.wildcard, true);

    recordWorkBaseline(db, base({ sourceRunId: 'run-2', edcDeclaration: undefined }));
    const undeclared = resolveEdcAuthority(db, 'work-1', 'EDC-A');
    assert.equal(undeclared.edc, null);
    assert.equal(undeclared.wildcard, true);
  });
});

test('改投影文件内容或默认指针不影响库内权威绑定', () => {
  withDb((db) => {
    const recorded = recordWorkBaseline(db, base());
    const projection = projectionOf(db, 'work-1');
    // 作业目录里的文件被改写后，重新按文件解析得到的是被改内容，校验必拒绝；库内基线不变。
    const rewritten = { ...projection, sourceRunId: 'run-evil' };
    assert.equal(verifyProjectionIntegrity(db, rewritten).code, 'PROJECTION_MISMATCH');
    // 默认指针（version 缺省）始终指向库内最新权威版本，不随文件改动。
    const authoritative = getWorkBaseline(db, 'work-1');
    assert.equal(authoritative.sourceRunId, 'run-1');
    assert.equal(authoritative.projectionDigest, recorded.projectionDigest);
    assert.equal(resolveEdcAuthority(db, 'work-1').edc, 'EDC-A');
  });
});

test('多角色上下文可分别查回，绑定与摘要互不相同', () => {
  withDb((db) => {
    recordWorkBaseline(db, base());
    const dm = resolveRoleBinding(db, 'work-1', 'clinical.dm');
    const ma = resolveRoleBinding(db, 'work-1', 'clinical.ma');
    assert.equal(dm.bindingRef, 'bind:dm-1');
    assert.equal(ma.bindingRef, 'bind:ma-1');
    assert.notEqual(dm.contextDigest, ma.contextDigest);
    assert.equal(resolveRoleBinding(db, 'work-1', 'clinical.unknown'), undefined);
    assert.deepEqual(
      listWorkBaselineBindings(db, 'work-1').map((row) => row.roleId),
      ['clinical.dm', 'clinical.ma'],
    );
  });
});

test('非法输入（重复角色/坏时间）零写入并抛 WORK_BASELINE_INVALID', () => {
  withDb((db) => {
    assert.throws(
      () => recordWorkBaseline(db, base({ bindings: [...bindings(), { roleId: 'clinical.dm', bindingRef: 'x', context: {} }] })),
      (error) => error instanceof WorkBaselineError && error.code === 'WORK_BASELINE_INVALID',
    );
    assert.throws(
      () => recordWorkBaseline(db, base({ createdAt: 'not-a-time' })),
      (error) => error instanceof WorkBaselineError && error.code === 'WORK_BASELINE_INVALID',
    );
    assert.equal(getWorkBaseline(db, 'work-1'), undefined);
  });
});
