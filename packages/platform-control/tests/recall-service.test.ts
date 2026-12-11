import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  createRecallService,
  parseDeliveryReferences,
  parseRecipients,
  type RecallPackageFact,
  type RecallService,
} from '../src/delivery/recall-service.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 交付包事实：清单只带 references 与接收方，其余段与召回无关；记录级接收对象与
 *  引用完整性标记由清单推出，等价于交付时的登记结果。 */
const packageFact = (
  packageId: string,
  references: Record<string, unknown> | undefined,
  patch: Partial<RecallPackageFact> = {},
): RecallPackageFact => {
  const manifest = {
    runId: `run-${packageId}`,
    appId: 'app-1',
    appVersion: '1.0.0',
    artifacts: [],
    review: null,
    recipients: [`team-${packageId}`],
    ...(references === undefined ? {} : { references }),
  };
  return {
    packageId,
    state: 'DELIVERED',
    runId: `run-${packageId}`,
    manifest,
    recipients: parseRecipients(manifest),
    referencesMissing: references === undefined,
    ...patch,
  };
};

/** 召回服务接到固定的交付包集合上，并记录被问到的状态。 */
const openService = (packages: readonly RecallPackageFact[]): { service: RecallService; states: string[][] } => {
  const states: string[][] = [];
  const service = createRecallService({
    packagesByState: (asked) => {
      states.push([...asked]);
      return packages.filter((entry) => asked.includes(entry.state));
    },
  });
  return { service, states };
};

test('宽容解析清单的 references 段：缺失与类型不对按缺处理', () => {
  assert.deepEqual(parseDeliveryReferences(undefined), {});
  assert.deepEqual(parseDeliveryReferences({ runId: 'run-1' }), {});
  assert.deepEqual(parseDeliveryReferences({ references: 'program:p1' }), {});
  assert.deepEqual(parseDeliveryReferences({ references: { programRef: 42, ruleRefs: 'r1', environmentVersion: '  ' } }), {});
  assert.deepEqual(parseDeliveryReferences({ references: { ruleRefs: ['r1', 7, '  ', 'r2'] } }), { ruleRefs: ['r1', 'r2'] });
  assert.deepEqual(
    parseDeliveryReferences({ references: { programRef: 'program:p1', ruleRefs: ['rule:r1'], environmentVersion: 'env:2026' } }),
    { programRef: 'program:p1', ruleRefs: ['rule:r1'], environmentVersion: 'env:2026' },
  );
});

test('按程序引用召回命中历史交付包并给出 Run 与接收对象', () => {
  const { service, states } = openService([
    packageFact('pkg-hit', { programRef: 'program:p1' }),
    packageFact('pkg-other', { programRef: 'program:p2' }),
  ]);
  const impact = service.recallImpact({ programRef: 'program:p1' });

  assert.deepEqual(states, [['SEALED', 'DELIVERED', 'RECEIVED']]);
  assert.equal(impact.defectKey, 'program:program:p1');
  assert.deepEqual(impact.impacted.map((entry) => entry.deliveryId), ['pkg-hit']);
  assert.deepEqual(impact.impactedRuns, ['run-pkg-hit']);
  assert.deepEqual(impact.recipients, ['team-pkg-hit']);
  assert.deepEqual(impact.unknown, []);
});

test('按规则引用召回命中历史交付包', () => {
  const { service } = openService([
    packageFact('pkg-hit', { ruleRefs: ['rule:r1', 'rule:r2'] }),
    packageFact('pkg-other', { ruleRefs: ['rule:r3'] }),
  ]);
  const impact = service.recallImpact({ ruleRefs: ['rule:r2'] });

  assert.deepEqual(impact.impacted.map((entry) => entry.deliveryId), ['pkg-hit']);
  assert.deepEqual(impact.impacted[0].matchedBy, ['rule:rule:r2']);
  assert.deepEqual(impact.unknown, []);
});

test('按环境版本召回命中历史交付包', () => {
  const { service } = openService([
    packageFact('pkg-hit', { environmentVersion: 'env:2026' }),
    packageFact('pkg-other', { environmentVersion: 'env:2025' }),
  ]);
  const impact = service.recallImpact({ environmentVersion: 'env:2026' });

  assert.deepEqual(impact.impacted.map((entry) => entry.deliveryId), ['pkg-hit']);
  assert.deepEqual(impact.impactedRuns, ['run-pkg-hit']);
  assert.deepEqual(impact.unknown, []);
});

test('没有引用或没有接收方的交付包进 unknown，撤回与取代的包不参与', () => {
  const { service } = openService([
    packageFact('pkg-bare', undefined),
    packageFact('pkg-no-recipient', { programRef: 'program:p1' }, {
      manifest: { runId: 'run-x', references: { programRef: 'program:p1' } },
      recipients: [],
    }),
    packageFact('pkg-withdrawn', { programRef: 'program:p1' }, { state: 'WITHDRAWN' }),
  ]);
  const impact = service.recallImpact({ programRef: 'program:p1' });

  assert.deepEqual(impact.impacted.map((entry) => entry.deliveryId), ['pkg-no-recipient']);
  // 受影响但没有接收对象的交付单列进 unaddressed，仍进 unknown（证据不足）；
  // 缺引用的 pkg-bare 也在 unknown 里。
  assert.deepEqual(impact.unaddressed, ['pkg-no-recipient']);
  assert.deepEqual(impact.unknown, ['pkg-bare', 'pkg-no-recipient']);
});

test('程序、规则、环境版本三类引用全缺时拒绝召回', () => {
  const { service, states } = openService([]);
  assert.throws(() => service.recallImpact({}), isPlatformError('RECALL_DEFECT_REFERENCE_REQUIRED'));
  assert.throws(
    () => service.recallImpact({ programRef: '  ', ruleRefs: ['', '  '], environmentVersion: '' }),
    isPlatformError('RECALL_DEFECT_REFERENCE_REQUIRED'),
  );
  assert.deepEqual(states, []);
});
