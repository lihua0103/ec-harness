import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FREEZE_BINDING_MISMATCH,
  FREEZE_DIMENSIONS,
  buildRunFreezeBinding,
  canonicalJson,
  collectRunFreeze,
  compareRunFreeze,
  digestOf,
  freezeCompleteness,
  readRunFreeze,
  runFreezeEnabled,
  timelineSummary,
  verifyRunFreezeBinding,
  writeRunFreeze,
} from './run-freeze.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const withTempDir = async (fn) => {
  const base = join(repoRoot, '.runtime', 'tmp');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'freeze-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

function sampleInput(overrides = {}) {
  return {
    binding: { tenantId: 'tenant-1', projectId: 'project-1', runId: 'run-1', roundId: 'R4' },
    app: { version: '0.3.43', commit: 'abc1234', dirty: false },
    knowledge: {
      manifestPath: 'packages/platform-knowledge/knowledge/manifest.json',
      manifestDigest: 'a'.repeat(64),
    },
    roles: [
      { roleId: 'clinical.dm-programmer', version: '2', guidance: '按模板写簿' },
      { roleId: 'clinical.qc', version: '2', guidanceDigest: 'b'.repeat(64) },
    ],
    model: { modelId: 'deepseek-v4', policyVersion: 'p1' },
    input: {
      files: [{ path: 'workspace/1-Protocal/protocol.docx', sha256: 'c'.repeat(64) }],
      paramsDigest: 'd'.repeat(64),
    },
    formation: {
      steps: [
        { stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'DONE', runId: 'run-1', lastReason: '完成' },
        { stepId: 'review', roleId: 'clinical.qc', state: 'PENDING', runId: null, lastReason: null },
      ],
    },
    timeline: {
      runStartedAt: '2026-12-22T00:00:00Z',
      lastUsableAt: '2026-12-22T00:10:00Z',
      steps: [{ stepId: 'lead', startedAt: '2026-12-22T00:00:00Z', endedAt: '2026-12-22T00:10:00Z', terminal: 'DONE' }],
      workerTimeoutMin: 120,
      concurrency: 3,
      gateMode: 'observe',
      autoCuration: false,
    },
    ...overrides,
  };
}

test('EL-01 七维齐全且同输入两次采集摘要一致', () => {
  const first = collectRunFreeze(sampleInput(), { now: '2026-12-22T01:00:00Z' });
  const second = collectRunFreeze(sampleInput(), { now: '2026-12-22T02:00:00Z' });
  assert.deepEqual(Object.keys(first.dimensions).sort(), [...FREEZE_DIMENSIONS].sort());
  assert.equal(first.schemaVersion, 'run-freeze/v1');
  assert.deepEqual(first.binding, { tenantId: 'tenant-1', projectId: 'project-1', runId: 'run-1', roundId: 'R4' });
  assert.equal(first.digest, second.digest, '同输入摘要必须一致（frozenAt 不入摘要）');
  assert.notEqual(first.frozenAt, second.frozenAt);
  assert.match(first.digest, /^[a-f0-9]{64}$/);
  assert.equal(first.nulls.length, 0);
  for (const role of first.dimensions.roles.items) {
    assert.match(role.guidanceDigest, /^[a-f0-9]{64}$/, '岗位只保留指导语摘要');
  }
  assert.ok(!JSON.stringify(first).includes('按模板写簿'), '冻结包只留指导语摘要，不落原文');
});

test('EL-01 强绑定：构造校验、进入摘要、逐项比对', () => {
  const binding = buildRunFreezeBinding({ tenantId: 'tenant-1', projectId: 'project-1', runId: 'run-1', roundId: 'R4' });
  assert.deepEqual(binding, { tenantId: 'tenant-1', projectId: 'project-1', runId: 'run-1', roundId: 'R4' });
  for (const field of ['tenantId', 'projectId', 'runId', 'roundId']) {
    assert.throws(() => buildRunFreezeBinding({ ...binding, [field]: '../escape' }), /FREEZE_INCOMPLETE/);
    assert.throws(() => buildRunFreezeBinding({ ...binding, [field]: '' }), /FREEZE_INCOMPLETE/);
    assert.throws(() => buildRunFreezeBinding({ ...binding, [field]: undefined }), /FREEZE_INCOMPLETE/);
  }
  assert.throws(() => buildRunFreezeBinding(null), /FREEZE_INCOMPLETE/);
  const freeze = collectRunFreeze(sampleInput());
  assert.deepEqual(verifyRunFreezeBinding(freeze, binding), { ok: true, reasons: [] });
  assert.equal(verifyRunFreezeBinding({}, binding).reasons[0], 'BINDING_MISSING');
  for (const [field, value] of [
    ['tenantId', 'tenant-2'], ['projectId', 'project-2'], ['runId', 'run-2'], ['roundId', 'R5'],
  ]) {
    const otherInput = field === 'runId'
      ? sampleInput({
        binding: { ...binding, runId: value },
        formation: { steps: [{ stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'DONE', runId: value, lastReason: null }] },
      })
      : sampleInput({ binding: { ...binding, [field]: value } });
    const other = collectRunFreeze(otherInput);
    assert.notEqual(other.digest, freeze.digest, `${field} 变化必须改变摘要`);
    const verdict = verifyRunFreezeBinding(freeze, { ...binding, [field]: value });
    assert.equal(verdict.ok, false);
    assert.ok(verdict.reasons.includes(FREEZE_BINDING_MISMATCH[field]));
  }
  // 缺绑定 / 绑定 run 不在队形步骤中均拒绝
  assert.throws(() => collectRunFreeze(sampleInput({ binding: null })), /FREEZE_INCOMPLETE/);
  assert.throws(() => collectRunFreeze(sampleInput({ binding: { ...binding, runId: 'run-unknown' } })), /FREEZE_INCOMPLETE/);
  // 经 options.binding 传入与 input.binding 同口径
  const viaOptions = collectRunFreeze({ ...sampleInput(), binding: undefined }, { binding });
  assert.equal(viaOptions.digest, freeze.digest);
});

test('EL-01 可选缺失显式为 null 并带原因码，不省略不补默认', () => {
  const freeze = collectRunFreeze(sampleInput({
    app: { version: '0.3.43', commit: 'abc1234' },
    model: { modelId: 'deepseek-v4' },
    timeline: { runStartedAt: '2026-12-22T00:00:00Z', gateMode: 'observe', autoCuration: false },
  }));
  assert.equal(freeze.dimensions.app.dirty, null);
  assert.equal(freeze.dimensions.model.policyVersion, null);
  assert.equal(freeze.dimensions.timeline.workerTimeoutMin, null);
  const fields = freeze.nulls.map((entry) => entry.field);
  assert.ok(fields.includes('dirty'));
  assert.ok(fields.includes('policyVersion'));
  assert.ok(fields.includes('workerTimeoutMin'));
  for (const entry of freeze.nulls) assert.ok(typeof entry.reason === 'string' && entry.reason.length > 0);
});

test('EL-01 七维缺键/无原因 null 显式原因且不误判 complete', () => {
  const freeze = collectRunFreeze(sampleInput());
  assert.deepEqual(freezeCompleteness(freeze), { complete: true, missingFields: [] });
  const missing = JSON.parse(JSON.stringify(freeze));
  delete missing.dimensions.model;
  delete missing.nulls;
  missing.digest = digestOf({ schemaVersion: freeze.schemaVersion, binding: missing.binding, dimensions: missing.dimensions });
  const completeness = freezeCompleteness(missing);
  assert.equal(completeness.complete, false, '缺维度键不得误判 complete');
  assert.deepEqual(completeness.missingFields, [{ field: 'model', reason: 'FREEZE_DIMENSION_MISSING' }]);
  assert.throws(
    () => writeRunFreeze({ freeze: missing, outDir: join(repoRoot, '4-DVP', 'freeze', 'R4') }),
    /FREEZE_DIMENSION_MISSING/,
  );
  const nulled = JSON.parse(JSON.stringify(freeze));
  nulled.dimensions.timeline = null;
  const nulledCompleteness = freezeCompleteness(nulled);
  assert.equal(nulledCompleteness.complete, false);
  assert.ok(nulledCompleteness.missingFields.some(
    (entry) => entry.field === 'timeline' && entry.reason === 'FREEZE_DIMENSION_NULL_UNREASONED',
  ));
});

test('EL-01 篡改/截断/摘要不一致/模型缺失均 FREEZE_INCOMPLETE', () => {
  const untampered = sampleInput();
  const content = collectRunFreeze(untampered).dimensions.input.contentDigest;
  assert.throws(() => collectRunFreeze(sampleInput({
    input: { ...untampered.input, expectedDigest: 'e'.repeat(64) },
  })), /FREEZE_INCOMPLETE/);
  // 断言未篡改时 expectedDigest 可通过
  assert.equal(collectRunFreeze(sampleInput({ input: { ...untampered.input, expectedDigest: content } })).digest.length, 64);
  assert.throws(() => collectRunFreeze(sampleInput({
    input: { ...untampered.input, truncated: true },
  })), /FREEZE_INCOMPLETE/);
  assert.throws(() => collectRunFreeze(sampleInput({
    knowledge: { manifestDigest: 'a'.repeat(64), guidanceDigest: 'f'.repeat(64) },
  })), /FREEZE_INCOMPLETE/);
  assert.throws(() => collectRunFreeze(sampleInput({
    model: { policyVersion: 'p1' },
  })), /FREEZE_INCOMPLETE/);
  assert.throws(() => collectRunFreeze(sampleInput({
    app: { version: '0.3.43' },
  })), /FREEZE_INCOMPLETE/);
  assert.throws(() => collectRunFreeze(sampleInput({
    knowledge: { manifestDigest: null },
  })), /FREEZE_INCOMPLETE/);
});

test('EL-01 冻结包不可变写入与读回自校验（含绑定）', async () => {
  await withTempDir(async (dir) => {
    const freeze = collectRunFreeze(sampleInput());
    const outDir = join(dir, '4-DVP', 'freeze', 'R4');
    const first = writeRunFreeze({ freeze, outDir });
    assert.equal(first.existed, false);
    assert.equal(existsSync(first.path), true);
    const again = writeRunFreeze({ freeze, outDir });
    assert.equal(again.existed, true);
    assert.equal(again.path, first.path);
    const reread = readRunFreeze(first.path);
    assert.equal(reread.digest, freeze.digest);
    assert.deepEqual(reread.binding, freeze.binding);
    // 篡改落盘内容后读回必须拒绝
    const parsed = JSON.parse(readFileSync(first.path, 'utf8'));
    parsed.dimensions.app.version = '9.9.9';
    writeFileSync(first.path, JSON.stringify(parsed));
    assert.throws(() => readRunFreeze(first.path), /FREEZE_INCOMPLETE/);
    // 篡改绑定（不含摘要重算）必须拒绝
    const rebind = JSON.parse(JSON.stringify(freeze));
    rebind.binding.projectId = 'project-2';
    writeFileSync(first.path, JSON.stringify(rebind));
    assert.throws(() => readRunFreeze(first.path), /FREEZE_INCOMPLETE/);
    // 缺绑定必须拒绝
    const unbound = JSON.parse(JSON.stringify(freeze));
    delete unbound.binding;
    writeFileSync(first.path, JSON.stringify(unbound));
    assert.throws(() => readRunFreeze(first.path), /FREEZE_INCOMPLETE/);
  });
});

test('EL-01 写入拒绝错 round 与越界输出目录', async () => {
  await withTempDir(async (dir) => {
    const freeze = collectRunFreeze(sampleInput());
    assert.throws(
      () => writeRunFreeze({ freeze, outDir: join(dir, '4-DVP', 'freeze', 'R5') }),
      /FREEZE_OUTDIR_MISMATCH/,
    );
    assert.throws(
      () => writeRunFreeze({ freeze, outDir: `${dir}/4-DVP/freeze/../R4` }),
      /FREEZE_OUTDIR_INVALID/,
    );
    assert.throws(
      () => writeRunFreeze({ freeze, outDir: join(dir, 'elsewhere') }),
      /FREEZE_OUTDIR_MISMATCH/,
    );
  });
});

test('EL-01 比对与离线时间轴视图', () => {
  const a = collectRunFreeze(sampleInput());
  const b = collectRunFreeze(sampleInput({ app: { version: '0.3.44', commit: 'abc1234', dirty: false } }));
  const same = compareRunFreeze(a, collectRunFreeze(sampleInput()));
  assert.equal(same.same, true);
  assert.deepEqual(same.differences, []);
  const diff = compareRunFreeze(a, b);
  assert.equal(diff.same, false);
  assert.deepEqual(diff.differences, ['app']);
  const timeline = timelineSummary(a);
  assert.deepEqual(timeline.done, ['lead']);
  assert.deepEqual(timeline.running, []);
  assert.deepEqual(timeline.pending, ['review']);
  assert.equal(timeline.lastUsableAt, '2026-12-22T00:10:00Z');
  assert.equal(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }] }), '{"a":[{"c":2,"d":1}],"b":1}');
  assert.equal(digestOf({ a: 1, b: 2 }), digestOf({ b: 2, a: 1 }));
  assert.equal(runFreezeEnabled({}), false);
  assert.equal(runFreezeEnabled({ DVP_RUN_FREEZE: '1' }), true);
});
