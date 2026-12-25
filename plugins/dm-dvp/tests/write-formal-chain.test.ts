/** 正式链写簿守卫（EL-04）：默认关时原行为不变；开启后禁 overwrite、按修订隔离 baseDir、
 *  fenceToken 旧写者被拒、第二写者 WRITE_RESERVED、私有 attempt 暂存区发布。全部合成夹具。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

process.env.DM_WORKSPACE_ROOTS = [process.cwd(), tmpdir()].join(delimiter);
import type { Context } from '@deepseek-ai/cordis';
import { DvpError } from '../src/parse.js';
import { writeDvpWorkbook, type FormalChainOptions, type FormalChainReservationGuard } from '../src/write.js';
import { apply, type DmDvpPluginOptions } from '../src/index.js';

const DOC = JSON.stringify({
  template: { useRegistry: false },
  project: { studyCode: 'SYN-001', dvpVersion: 'V2.0' },
  crossField: [{
    id: 'EC-R01', changeMark: 'Add/V2.0', visits: 'All',
    formName: 'Adverse Event', targetField: 'AE End Date',
    relatedFields: ['AE Start Date'], queryType: 'Date',
    discrepancyText: 'End date precedes start date.',
    logic: 'fire when AE End Date < AE Start Date',
  }],
  fieldLevel: [{
    changeMark: { action: 'Add', version: 'V2.0' },
    formOid: 'AE', formName: 'Adverse Event', fieldOid: 'AEEND', preText: 'End Date',
    controlType: 'DateTime', dataFormat: 'dd MMM yyyy',
    isLog: false, isRequired: true, queryFutureDate: true, queryNonConformance: false,
  }],
  manualReview: [{
    id: 'MR-R01', visits: 'All', formName: 'Adverse Event',
    relatedFields: 'AE Term', reportDescription: 'Reviewer inspects duplicates.',
    discrepancyText: 'Potential duplicate.',
    logic: 'fire when AE Term is not missing',
  }],
  dynamic: [{
    id: 'DY-R01', changeMark: 'Add/V2.0', formName: 'VS', fieldName: 'VSPOS', type: 'Dynamic Field',
    visits: 'All', discrepancyText: 'Position updates per visit.', condition: 'VSPOS = "STANDING"',
  }],
  versionHistory: [{ version: 'V2.0', date: '2026-11-10', modifiedBy: 'DM', comments: 'Synthetic draft.' }],
});

const withTempDir = (run: (dir: string) => void | Promise<void>) => async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-formal-'));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const isDvpError = (code: string) => (error: unknown) =>
  error instanceof DvpError && error.code === code;

const formalOf = (overrides: Partial<FormalChainOptions> = {}): FormalChainOptions => ({
  revision: 1,
  attemptId: 'attempt-1',
  fenceToken: 'fence-1',
  ...overrides,
});

interface GuardCall {
  baseDir: string;
  relativePath: string;
  attemptId: string;
  revision: string;
  fenceToken: string;
  sha256?: string;
}

const recordingGuard = (outcome: { ok: true } | { ok: false; code: 'WRITE_RESERVED' | 'FENCE_STALE_WRITE_REJECTED' } = { ok: true }) => {
  const calls: GuardCall[] = [];
  const commits: GuardCall[] = [];
  const aborts: GuardCall[] = [];
  const guard: FormalChainReservationGuard = {
    reserve: (input) => {
      calls.push({ ...input });
      return outcome;
    },
    commit: (input) => { commits.push({ ...input }); },
    abort: (input) => { aborts.push({ ...input }); },
  };
  return { guard, calls, commits, aborts };
};

/** 只实现 apply 用到的注册面；直接取出写簿工具。
 *  A01-01 r9：宿主上下文按真实语义显式声明——本文件验证正式写簿链，宿主明示非 Run
 *  （retrievalContext()=NOT_APPLICABLE，不伪造检索账）；bareHost:true 时撤除声明，
 *  用于验证未知宿主被门禁 UNVERIFIED 拒绝且不产生落盘。 */
function pluginTools(options: DmDvpPluginOptions = {}, bareHost = false): Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }> {
  const tools = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>();
  const ctx = {
    clinicalKnowledge: {
      registerContribution: () => () => {},
      registerValidator: () => () => {},
      registerAgentManifest: () => {},
      importSeeds: () => ({}),
      ...(bareHost ? {} : { retrievalContext: () => ({ status: 'NOT_APPLICABLE' as const }) }),
    },
    effect: () => {},
    inject: () => {},
    skills: { register: () => {} },
    tools: {
      register: (tool: { name: string; execute: (args: unknown, exec: unknown) => Promise<unknown> }) => {
        tools.set(tool.name, tool);
      },
    },
  };
  apply(ctx as unknown as Context, options);
  return tools;
}

const exec = { signal: new AbortController().signal };

test('默认关：未注入 formalChain 时原行为不变（默认拒覆盖、overwrite:true 可覆盖）', withTempDir((dir) => {
  const first = writeDvpWorkbook(dir, 'out.xlsx', DOC);
  assert.ok(existsSync(first.outputPath));
  // 既有行为：默认拒绝覆盖已存在文件。
  assert.throws(() => writeDvpWorkbook(dir, 'out.xlsx', DOC), isDvpError('OVERWRITE_NOT_ALLOWED'));
  // 既有行为：显式 overwrite:true 正常覆盖（正式链关闭时不生效）。
  const second = writeDvpWorkbook(dir, 'out.xlsx', DOC, { overwrite: true });
  assert.ok(existsSync(second.outputPath));
}));

test('正式链 overwrite:true 与任何覆盖语义 → REVISION_OVERWRITE_FORBIDDEN，且不落盘', withTempDir((dir) => {
  assert.throws(
    () => writeDvpWorkbook(dir, 'out.xlsx', DOC, {
      overwrite: true,
      formalChain: formalOf(),
    }),
    isDvpError('REVISION_OVERWRITE_FORBIDDEN'),
  );
  assert.equal(existsSync(join(dir, 'out.xlsx')), false);
  // 已存在目标的覆盖语义（即使 overwrite 未给）同样按正式链拒绝。
  const ok = writeDvpWorkbook(dir, 'exists.xlsx', DOC, { formalChain: formalOf() });
  assert.ok(existsSync(ok.outputPath));
  assert.throws(
    () => writeDvpWorkbook(dir, 'exists.xlsx', DOC, { formalChain: formalOf() }),
    isDvpError('REVISION_OVERWRITE_FORBIDDEN'),
  );
}));

test('正式链同 baseDir 新修订物化被拒；切换修订必须换修订隔离目录', withTempDir((dir) => {
  const first = writeDvpWorkbook(dir, 'out.xlsx', DOC, { formalChain: formalOf({ revision: 1 }) });
  assert.ok(existsSync(first.outputPath));
  // 同 baseDir 出现新修订：拒绝（bytes 相同的全新路径也不允许原地复用旧目录）。
  assert.throws(
    () => writeDvpWorkbook(dir, 'out-v2.xlsx', DOC, { formalChain: formalOf({ revision: 2 }) }),
    isDvpError('REVISION_OVERWRITE_FORBIDDEN'),
  );
  assert.equal(existsSync(join(dir, 'out-v2.xlsx')), false);
  // 换新修订目录（新 baseDir）后可以物化新修订。
  const revisionDir = join(dir, 'rev-2');
  mkdirSync(revisionDir);
  const second = writeDvpWorkbook(revisionDir, 'out.xlsx', DOC, { formalChain: formalOf({ revision: 2 }) });
  assert.ok(existsSync(second.outputPath));
  assert.equal(second.sha256.length, 64);
  assert.notEqual(second.outputPath, first.outputPath);
}));

test('正式链旧 fenceToken → FENCE_STALE_WRITE_REJECTED；暂存区不残留目标', withTempDir((dir) => {
  const guard = recordingGuard({ ok: false, code: 'FENCE_STALE_WRITE_REJECTED' });
  assert.throws(
    () => writeDvpWorkbook(dir, 'out.xlsx', DOC, {
      formalChain: formalOf({ attemptId: 'attempt-stale', fenceToken: 'fence-old', reservation: guard.guard }),
    }),
    isDvpError('FENCE_STALE_WRITE_REJECTED'),
  );
  assert.equal(existsSync(join(dir, 'out.xlsx')), false);
  assert.equal(guard.calls.length, 1);
  assert.equal(guard.calls[0].fenceToken, 'fence-old');
  assert.equal(guard.commits.length, 0);
  assert.equal(guard.aborts.length, 0);
}));

test('正式链第二写者 WRITE_RESERVED（守卫拒绝与同进程快速拒绝两条路径）', withTempDir((dir) => {
  const guard = recordingGuard({ ok: false, code: 'WRITE_RESERVED' });
  assert.throws(
    () => writeDvpWorkbook(dir, 'contended.xlsx', DOC, {
      formalChain: formalOf({ attemptId: 'attempt-2', reservation: guard.guard }),
    }),
    isDvpError('WRITE_RESERVED'),
  );
  assert.equal(existsSync(join(dir, 'contended.xlsx')), false);
  assert.equal(guard.calls.length, 1);
  assert.equal(guard.aborts.length, 0);

  // 同进程快速拒绝：第一写者成功后，同 baseDir 同修订第二写者被拒。
  const okGuard = recordingGuard();
  const first = writeDvpWorkbook(dir, 'first.xlsx', DOC, {
    formalChain: formalOf({ attemptId: 'attempt-a', reservation: okGuard.guard }),
  });
  assert.ok(existsSync(first.outputPath));
  assert.equal(okGuard.commits.length, 1);
  assert.equal(okGuard.commits[0].sha256, first.sha256);
  assert.equal(okGuard.commits[0].relativePath, 'first.xlsx');
  assert.throws(
    () => writeDvpWorkbook(dir, 'second.xlsx', DOC, {
      formalChain: formalOf({ attemptId: 'attempt-b', reservation: okGuard.guard }),
    }),
    isDvpError('WRITE_RESERVED'),
  );
  assert.equal(existsSync(join(dir, 'second.xlsx')), false);
}));

test('正式链写入前落私有 attempt 暂存区、校验后发布，目标与回执摘要一致', withTempDir((dir) => {
  const guard = recordingGuard();
  const result = writeDvpWorkbook(dir, 'out.xlsx', DOC, {
    formalChain: formalOf({ attemptId: 'attempt-stage', reservation: guard.guard }),
  });
  assert.ok(existsSync(result.outputPath));
  assert.equal(guard.calls.length, 1);
  assert.equal(guard.calls[0].relativePath, 'out.xlsx');
  assert.equal(guard.calls[0].attemptId, 'attempt-stage');
  assert.equal(guard.calls[0].revision, '1');
  // 私有暂存区目录按 attempt 隔离，发布后暂存文件被移走不残留。
  const stagingDir = join(dir, '.formal-staging', 'attempt-stage');
  assert.ok(existsSync(stagingDir));
  assert.deepEqual(readdirSync(stagingDir), []);
  assert.equal(guard.commits.length, 1);
  assert.equal(guard.commits[0].sha256, result.sha256);
}));

test('正式链参数缺失/非法时拒绝（含 . / .. / 路径分隔符/盘符），不产生落盘副作用', withTempDir((dir) => {
  const badAttemptIds = ['.', '..', '../escape', '..\\escape', 'a/b', 'a\\b', 'C:\\evil', 'C:', 'a..b', '.hidden', 'a.', 'bad id'];
  for (const attemptId of badAttemptIds) {
    assert.throws(
      () => writeDvpWorkbook(dir, 'out.xlsx', DOC, { formalChain: formalOf({ attemptId }) }),
      isDvpError('FORMAL_CHAIN_INVALID'),
    );
  }
  assert.throws(
    () => writeDvpWorkbook(dir, 'out.xlsx', DOC, { formalChain: formalOf({ fenceToken: '' }) }),
    isDvpError('FORMAL_CHAIN_INVALID'),
  );
  for (const revision of ['.', '..', '../x', 'C:\\evil', 'a/b']) {
    assert.throws(
      () => writeDvpWorkbook(dir, 'out.xlsx', DOC, { formalChain: formalOf({ revision }) }),
      isDvpError('FORMAL_CHAIN_INVALID'),
    );
  }
  assert.equal(existsSync(join(dir, 'out.xlsx')), false);
  assert.equal(existsSync(join(dir, '.formal-staging')), false);
}));

test('插件入口仅通过注入选项开启正式链：overwrite:true → REVISION_OVERWRITE_FORBIDDEN，第二写者 WRITE_RESERVED', withTempDir(async (dir) => {
  const write = pluginTools({
    formalChain: formalOf({ attemptId: 'attempt-plugin', reservation: recordingGuard().guard }),
  }).get('dm_dvp_write_workbook');
  assert.ok(write);
  const denied = (await write.execute(
    { directory: dir, outputPath: 'out.xlsx', documentJson: DOC, overwrite: true },
    exec,
  )) as { ok?: boolean; code?: string };
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'REVISION_OVERWRITE_FORBIDDEN');
  assert.equal(existsSync(join(dir, 'out.xlsx')), false);

  const first = (await write.execute(
    { directory: dir, outputPath: 'out.xlsx', documentJson: DOC },
    exec,
  )) as { ok?: boolean; outputPath?: string; retrievalGate?: { status?: string } };
  assert.ok(first.outputPath && existsSync(first.outputPath));
  assert.equal(first.retrievalGate?.status, 'NOT_APPLICABLE', '宿主明示非 Run，门禁回执透传');
  const second = (await write.execute(
    { directory: dir, outputPath: 'out-2.xlsx', documentJson: DOC },
    exec,
  )) as { ok?: boolean; code?: string };
  assert.equal(second.ok, false);
  assert.equal(second.code, 'WRITE_RESERVED');
}));

test('插件入口未知宿主（无 retrievalContext 声明）被门禁 UNVERIFIED 拒绝且不落盘', withTempDir(async (dir) => {
  const write = pluginTools({}, true).get('dm_dvp_write_workbook');
  assert.ok(write);
  const denied = (await write.execute(
    { directory: dir, outputPath: 'out.xlsx', documentJson: DOC, overwrite: true },
    exec,
  )) as { ok?: boolean; code?: string };
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'KNOWLEDGE_RETRIEVAL_UNVERIFIED');
  assert.equal(existsSync(join(dir, 'out.xlsx')), false, '未知宿主拒绝不得产生任何落盘');
  const second = (await write.execute(
    { directory: dir, outputPath: 'out.xlsx', documentJson: DOC },
    exec,
  )) as { ok?: boolean; code?: string };
  assert.equal(second.ok, false);
  assert.equal(second.code, 'KNOWLEDGE_RETRIEVAL_UNVERIFIED');
  assert.equal(existsSync(join(dir, 'out.xlsx')), false);
}));

test('插件入口默认关：原行为不变（同工作区二次写仍为 WRITE_ONCE_VIOLATION）', withTempDir(async (dir) => {
  const write = pluginTools().get('dm_dvp_write_workbook');
  assert.ok(write);
  const first = (await write.execute(
    { directory: dir, outputPath: 'out.xlsx', documentJson: DOC },
    exec,
  )) as { ok?: boolean; outputPath?: string };
  assert.ok(first.outputPath && existsSync(first.outputPath));
  const second = (await write.execute(
    { directory: dir, outputPath: 'out-2.xlsx', documentJson: DOC },
    exec,
  )) as { ok?: boolean; code?: string };
  assert.equal(second.ok, false);
  assert.equal(second.code, 'WRITE_ONCE_VIOLATION');
}));
