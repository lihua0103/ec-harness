import test from 'node:test';
import assert from 'node:assert/strict';
import { admitRelease, releaseTierInputOf } from '../src/delivery/release-admission.js';
import type { ReleaseTierConfig } from '../src/config-autonomy.js';
import type { Scenario } from '../src/scenarios/scenario-schema.js';

/** 部署配置：开发+合成、不受监管、签署规则已知、租户上限 A2。 */
const developmentSynthetic: ReleaseTierConfig = {
  environment: 'development',
  dataClass: 'synthetic',
  regulated: false,
  tenantCap: 'A2',
  signingRulesKnown: true,
};

/** 部署配置：生产+真实数据、不受监管、签署规则已知、租户上限 A2。 */
const productionReal: ReleaseTierConfig = {
  environment: 'production',
  dataClass: 'real',
  regulated: false,
  tenantCap: 'A2',
  signingRulesKnown: true,
};

/** 场景声明了独立复核岗位（合著结构里的 independentReview）。 */
const reviewedScenario: Pick<Scenario, 'coauthorStructure'> = {
  coauthorStructure: {
    leadAuthor: { roleId: 'clinical.dm', section: '统计' },
    contributions: [{ section: '统计', contributorRoles: ['clinical.stat'], degradable: false }],
    independentReview: { roleId: 'clinical.qa' },
  },
};

/** 场景未声明独立复核。 */
const unreviewedScenario: Pick<Scenario, 'coauthorStructure'> = {};

/** 复核岗位与主笔同岗（同岗自审）。 */
const selfReviewByLead: Pick<Scenario, 'coauthorStructure'> = {
  coauthorStructure: {
    leadAuthor: { roleId: 'clinical.dm', section: '统计' },
    contributions: [{ section: '统计', contributorRoles: ['clinical.stat'], degradable: false }],
    independentReview: { roleId: 'clinical.dm' },
  },
};

/** 复核岗位与某条供稿岗位同岗（同岗自审）。 */
const selfReviewByContributor: Pick<Scenario, 'coauthorStructure'> = {
  coauthorStructure: {
    leadAuthor: { roleId: 'clinical.dm', section: '统计' },
    contributions: [{ section: '统计', contributorRoles: ['clinical.stat'], degradable: false }],
    independentReview: { roleId: 'clinical.stat' },
  },
};

const meta = { decidedAt: '2026-12-10T00:00:00.000Z', actor: 'session:release' };

test('complete configuration with an independent review admits development synthetic work as A2', () => {
  const input = releaseTierInputOf({ config: developmentSynthetic, scenario: reviewedScenario });
  assert.equal(input.independence, 'human-review');
  assert.equal(input.trackRecordMet, false);

  const { verdict, receipt } = admitRelease(input, meta);
  assert.equal(verdict.tier, 'A2');
  assert.equal(verdict.autoReleasable, true);
  assert.deepEqual(verdict.basis, ['DEVELOPMENT_SYNTHETIC_A2']);
  assert.equal(receipt.tier, 'A2');
  assert.equal(receipt.autoReleasable, true);
  assert.equal(receipt.environment, 'development');
  assert.equal(receipt.dataClass, 'synthetic');
  assert.equal(receipt.independence, 'human-review');
  assert.equal(receipt.trackRecordMet, false);
  assert.equal(receipt.tenantCap, 'A2');
  assert.equal(receipt.decidedAt, meta.decidedAt);
  assert.equal(receipt.actor, meta.actor);
  // 回执的 basis 是副本，改回执不能回写判定结论。
  assert.notEqual(receipt.basis, verdict.basis);
});

test('a scenario without an independent review is not independent QC and stays A1', () => {
  const input = releaseTierInputOf({ config: developmentSynthetic, scenario: unreviewedScenario });
  assert.equal(input.independence, 'none');

  const { verdict, receipt } = admitRelease(input, meta);
  assert.equal(verdict.tier, 'A1');
  assert.equal(verdict.autoReleasable, false);
  assert.deepEqual(verdict.basis, ['INDEPENDENT_QC_MISSING']);
  assert.equal(receipt.independence, 'none');
  assert.equal(receipt.tier, 'A1');
});

test('trackRecordMet defaults to false so production real work stays A1', () => {
  const input = releaseTierInputOf({ config: productionReal, scenario: reviewedScenario });
  assert.equal(input.trackRecordMet, false);

  const { verdict } = admitRelease(input, meta);
  assert.equal(verdict.tier, 'A1');
  assert.deepEqual(verdict.basis, ['REAL_PROJECT_DEFAULT_A1']);

  const met = releaseTierInputOf({ config: productionReal, scenario: reviewedScenario, trackRecordMet: true });
  const admitted = admitRelease(met, meta);
  assert.equal(admitted.verdict.tier, 'A2');
  assert.equal(admitted.verdict.autoReleasable, true);
  assert.deepEqual(admitted.verdict.basis, ['TRACK_RECORD_MET_TENANT_CAP_ALLOWS']);
  assert.equal(admitted.receipt.trackRecordMet, true);
});

test('regulated work is always A1 and notes unknown signing rules', () => {
  const input = releaseTierInputOf({
    config: { ...developmentSynthetic, regulated: true, signingRulesKnown: false },
    scenario: reviewedScenario,
  });
  const { verdict } = admitRelease(input, meta);
  assert.equal(verdict.tier, 'A1');
  assert.equal(verdict.autoReleasable, false);
  assert.deepEqual(verdict.basis, ['REGULATED_ALWAYS_A1', 'SIGNING_RULES_UNKNOWN_HOLD_A1']);
});

test('a configured tenant cap is carried into the tier input and receipt', () => {
  const capped = releaseTierInputOf({
    config: { ...productionReal, tenantCap: 'A1' },
    scenario: reviewedScenario,
    trackRecordMet: true,
  });
  assert.equal(capped.tenantCap, 'A1');
  const { verdict, receipt } = admitRelease(capped, meta);
  assert.equal(verdict.tier, 'A1');
  assert.equal(receipt.tenantCap, 'A1');
});

test('复核岗位与主笔同岗时不算独立评审，不能自动放行', () => {
  const input = releaseTierInputOf({ config: developmentSynthetic, scenario: selfReviewByLead });
  assert.equal(input.independence, 'none');

  const { verdict, receipt } = admitRelease(input, meta);
  assert.equal(verdict.tier, 'A1');
  assert.equal(verdict.autoReleasable, false);
  assert.deepEqual(verdict.basis, ['INDEPENDENT_QC_MISSING']);
  assert.equal(receipt.independence, 'none');
});

test('复核岗位与供稿岗位同岗时同样不算独立评审，不能自动放行', () => {
  const input = releaseTierInputOf({ config: developmentSynthetic, scenario: selfReviewByContributor });
  assert.equal(input.independence, 'none');

  const { verdict } = admitRelease(input, meta);
  assert.equal(verdict.tier, 'A1');
  assert.equal(verdict.autoReleasable, false);
  assert.deepEqual(verdict.basis, ['INDEPENDENT_QC_MISSING']);
});

test('主笔信息缺失时不给独立评审，不能自动放行', () => {
  const missingLead = {
    coauthorStructure: {
      contributions: [{ section: '统计', contributorRoles: ['clinical.stat'], degradable: false }],
      independentReview: { roleId: 'clinical.qa' },
    },
  } as unknown as Pick<Scenario, 'coauthorStructure'>;
  const input = releaseTierInputOf({ config: developmentSynthetic, scenario: missingLead });
  assert.equal(input.independence, 'none');

  const { verdict, receipt } = admitRelease(input, meta);
  assert.equal(verdict.tier, 'A1');
  assert.equal(verdict.autoReleasable, false);
  assert.deepEqual(verdict.basis, ['INDEPENDENT_QC_MISSING']);
  assert.equal(receipt.independence, 'none');
});
