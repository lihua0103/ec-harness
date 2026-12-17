/** defaultNoProgressLimits 环境覆盖的测试：有效正整数覆盖默认、非法值与缺省回落默认。
 *  每例前后保存并恢复相关环境变量，不污染其他用例。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultNoProgressLimits } from '../src/autonomy/no-progress-wiring.js';

const ENV_NAMES = [
  'DSH_NO_PROGRESS_MAX_IDENTICAL_CALLS',
  'DSH_NO_PROGRESS_MAX_STEPS',
  'DSH_NO_PROGRESS_MAX_DURATION_MS',
  'DSH_NO_PROGRESS_ARTIFACT_STALL_MS',
] as const;

/** 用例内统一改环境，结束后全部还原（含原本不存在的键要删掉）。 */
function withEnv(values: Record<string, string | undefined>, body: () => void): void {
  const saved = ENV_NAMES.map((name) => [name, process.env[name]] as const);
  try {
    for (const name of ENV_NAMES) {
      if (values[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = values[name];
      }
    }
    body();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

const DEFAULTS = { maxIdenticalCalls: 3, maxSteps: 40, maxDurationMs: 900_000, artifactStallMs: 300_000 };

test('env 有效正整数时逐键覆盖默认阈值', () => {
  withEnv({
    DSH_NO_PROGRESS_MAX_IDENTICAL_CALLS: '5',
    DSH_NO_PROGRESS_MAX_STEPS: '400',
    DSH_NO_PROGRESS_MAX_DURATION_MS: '2700000',
    DSH_NO_PROGRESS_ARTIFACT_STALL_MS: '900000',
  }, () => {
    assert.deepEqual(defaultNoProgressLimits(), {
      maxIdenticalCalls: 5,
      maxSteps: 400,
      maxDurationMs: 2_700_000,
      artifactStallMs: 900_000,
    });
  });
});

test('env 非法值（非正整数/空白）回落默认且不影响其他键', () => {
  withEnv({
    DSH_NO_PROGRESS_MAX_IDENTICAL_CALLS: 'abc',
    DSH_NO_PROGRESS_MAX_STEPS: '0',
    DSH_NO_PROGRESS_MAX_DURATION_MS: '-100',
    DSH_NO_PROGRESS_ARTIFACT_STALL_MS: '  ',
  }, () => {
    assert.deepEqual(defaultNoProgressLimits(), DEFAULTS);
  });
});

test('env 超大数值（超出安全整数范围）回落默认', () => {
  withEnv({ DSH_NO_PROGRESS_MAX_STEPS: '1e21' }, () => {
    assert.deepEqual(defaultNoProgressLimits(), DEFAULTS);
  });
});

test('env 缺省时返回语义默认值', () => {
  withEnv({}, () => {
    assert.deepEqual(defaultNoProgressLimits(), DEFAULTS);
  });
});
