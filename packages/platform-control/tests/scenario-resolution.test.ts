import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { matchScenario, type ScenarioMatchCriteria } from '../src/scenarios/scenario-match.js';
import { createBuiltinScenarioRegistry } from '../src/scenarios/scenario-registry.js';
import { SCENARIO_CATALOG_V1, matchScenarioInCatalog } from '../src/scenario-catalog.js';

const registry = createBuiltinScenarioRegistry();
const code = (expected: string) => (error: unknown) => error instanceof PlatformError && error.code === expected;
const listing = { appId: 'ec.listing', inputArtifactTypes: ['listing_output'] };
const dvp = { appId: 'ec.dvp', inputArtifactTypes: ['dvp_check_sheet'] };

for (const reversed of [false, true]) {
  const order = <T>(items: readonly T[]) => reversed ? [...items].reverse() : [...items];
  const resolveBoth = (criteria: ScenarioMatchCriteria) => [
    () => matchScenario({ ...registry, list: () => order(registry.list()) }, criteria),
    () => matchScenarioInCatalog(order(SCENARIO_CATALOG_V1), criteria),
  ];

  test(`shared and mixed evidence requires explicit clarification, reversed=${reversed}`, () => {
    for (const criteria of [
      listing, dvp, { ...dvp, inputArtifactTypes: ['check_rule_sheet'] },
      { ...listing, appDefaultScenarioId: 'listing.produce' },
      { ...listing, inputArtifactTypes: ['protocol_schedule_table', 'listing_output'] },
      { ...listing, inputArtifactTypes: ['listing_output', 'protocol_schedule_table'] },
    ]) for (const run of resolveBoth(criteria)) assert.throws(run, code('SCENARIO_CLARIFICATION_REQUIRED'));
  });

  test(`declaration, unique evidence and ordinary defaults stay distinct, reversed=${reversed}`, () => {
    // 2026-12-26 自主场景：内置业务场景均为策略型（planningMode='autonomous'），不再声明固定队形；
    // 未给计划时队形记为 autonomous（真实队形由计划冻结时 formationKindOfPlan 推导）；无场景仍为单人直达。
    const cases = [
      [{ ...listing, declaredScenarioId: 'listing.rerun-batch' }, 'declared', 'autonomous'],
      [{ ...dvp, declaredScenarioId: 'dvp.produce' }, 'declared', 'autonomous'],
      [{ ...listing, inputArtifactTypes: ['protocol_schedule_table', 'protocol_schedule_table'] }, 'matched', 'autonomous'],
      [{ ...dvp, inputArtifactTypes: [], appDefaultScenarioId: 'dvp.revise' }, 'default', 'autonomous'],
      [{ appId: 'ec.unconfigured', inputArtifactTypes: [] }, 'default', 'single-direct'],
    ] as const;
    for (const [criteria, match, formation] of cases) for (const run of resolveBoth(criteria)) {
      const actual = run();
      assert.equal(actual.match, match);
      assert.equal(actual.formation, formation);
      assert.equal(!!actual.annotation, match === 'default');
    }
  });

  test(`unknown or cross-app declarations and defaults cannot fall through, reversed=${reversed}`, () => {
    for (const id of ['dvp.revise', 'missing', '']) {
      for (const run of resolveBoth({ ...listing, inputArtifactTypes: ['protocol_schedule_table'], declaredScenarioId: id })) {
        assert.throws(run, code('SCENARIO_INVALID'));
      }
      for (const run of resolveBoth({ ...listing, inputArtifactTypes: [], appDefaultScenarioId: id })) {
        assert.throws(run, code('APP_SCENARIO_UNKNOWN'));
      }
    }
  });

  test(`a highest retired revision cannot reactivate an earlier declaration, reversed=${reversed}`, () => {
    const current = SCENARIO_CATALOG_V1.find(entry => entry.scenarioId === 'listing.produce')!;
    const entries = order([...SCENARIO_CATALOG_V1, { ...current, version: 2, status: 'retired' as const }]);
    assert.equal(matchScenarioInCatalog(entries, listing).scenario?.scenarioId, 'listing.rerun-batch');
    assert.throws(() => matchScenarioInCatalog(entries, { ...listing, declaredScenarioId: current.scenarioId }), code('SCENARIO_INVALID'));
    assert.throws(() => matchScenarioInCatalog(entries, {
      ...listing, inputArtifactTypes: [], appDefaultScenarioId: current.scenarioId,
    }), code('APP_SCENARIO_UNKNOWN'));
  });
}
