// 场景目录与队形声明（SCN-02/03/04）：内存库建表后验证五场景登记可查、七种队形声明格式校验、
// 合著结构决定默认队形、匹配依据与默认队形标注、必备角色下限与允许角色上限。
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { applyScenarioAutonomySchema } from '../src/scenario-autonomy-schema.js';
import { applyScenarioCatalogSchema } from '../src/scenario-catalog-schema.js';
import {
  FORMATION_DECLARATION_FORMATS,
  SCENARIO_CATALOG_V1,
  defaultFormationFor,
  formationDeclarationGet,
  formationDeclarationPut,
  matchScenarioInCatalog,
  scenarioCatalogGet,
  scenarioCatalogListActive,
  scenarioCatalogPut,
  validateFormationDeclaration,
  validateFormationRoles,
  type CoauthorDeclaration,
} from '../src/scenario-catalog.js';
import { PlatformError } from '../src/registry.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const T0 = '2026-01-01T00:00:00.000Z';
const REQUIRED_SCENARIOS = [
  'dvp.produce', 'dvp.revise', 'listing.produce', 'listing.rerun-batch', 'participants.produce', 'viz.produce', 'edc.build', 'dvp.distill', 'edc.distill',
];

/** 建内存库并只建场景目录两张表（不注册阶梯），调用方负责 close。 */
const catalogDb = (t: TestContext): PgConnection => {
  const db = openFixtureDb(t);
  applyScenarioCatalogSchema(db);
  return db;
};

/** 五场景全部落库：目录行 + 每场景默认队形的一份声明。 */
const seedCatalog = (db: PgConnection): void => {
  for (const entry of SCENARIO_CATALOG_V1) scenarioCatalogPut(db, entry, T0);
};

const dvpCoauthor: CoauthorDeclaration = {
  leadAuthor: { roleId: 'clinical.dm-programmer', section: '文档结构、术语、编号、总则' },
  contributions: [
    { section: '质疑规则、清理流程、外部数据核对', contributorRoles: ['clinical.dm'], arbitrationRole: 'clinical.dm-lead', degradable: true },
    { section: '访视与表单结构、字段与单位', contributorRoles: ['clinical.dbd'], degradable: true },
    { section: 'EDC 实现写法', contributorRoles: ['clinical.dbd'], degradable: true },
    { section: '派生变量与分析相关核查', contributorRoles: ['clinical.stats'], degradable: true },
    { section: '医学编码、医学审阅、安全范围', contributorRoles: ['clinical.medical'], degradable: true },
  ],
  independentReview: { roleId: 'clinical.qc' },
};

test('five scenarios are registered and readable back by id (SCN-02)', (t) => {
  const db = catalogDb(t);
  try {
    seedCatalog(db);
    const active = scenarioCatalogListActive(db);
    assert.deepEqual(active.map((row) => row.scenarioId), [...REQUIRED_SCENARIOS].sort());
    for (const id of REQUIRED_SCENARIOS) {
      const row = scenarioCatalogGet(db, id);
      assert.ok(row, `scenario ${id} must be readable`);
      assert.equal(row.status, 'active');
      assert.equal(row.version, 1);
      assert.ok(row.matchCriteria.apps.length > 0, `${id} must declare apps`);
    }
    assert.equal(scenarioCatalogGet(db, 'dvp.produce')!.defaultFormation, 'autonomous');
    assert.equal(scenarioCatalogGet(db, 'missing.scenario'), undefined);
  } finally {
    closeFixtureDb(db);
  }
});

test('seven formation declaration formats validate; missing fields are rejected (SCN-03)', (t) => {
  assert.equal(FORMATION_DECLARATION_FORMATS.length, 7);
  const valid = [
    { formationId: 'coauthor', leadAuthor: { roleId: 'clinical.dm-programmer' }, contributions: [{ contributorRoles: ['clinical.dm'] }] },
    { formationId: 'single-direct', roleId: 'clinical.dm', selfChecks: ['schema'] },
    { formationId: 'production-qc', producerRoleId: 'clinical.dm', reviewerRoleId: 'clinical.qc' },
    { formationId: 'review-board', panelRoles: ['clinical.dm', 'clinical.stats'], subject: '方案修订影响' },
    { formationId: 'relay', steps: ['crf', 'dvp', 'edc'] },
    { formationId: 'consult', consultantRoleId: 'clinical.stats', question: '派生规则是否影响分析' },
    { formationId: 'sparring', expertRoleId: 'clinical.stats', traineeRoleId: 'clinical.dm', rounds: 3 },
  ];
  for (const declaration of valid) {
    assert.deepEqual(validateFormationDeclaration(declaration), { ok: true, problems: [] }, `${declaration.formationId} should pass`);
  }
  const missing = validateFormationDeclaration({ formationId: 'production-qc', producerRoleId: 'clinical.dm' });
  assert.equal(missing.ok, false);
  assert.ok(missing.problems.some((problem) => problem.includes('reviewerRoleId')));
  const unknownKey = validateFormationDeclaration({ formationId: 'relay', steps: ['a'], surprise: 1 });
  assert.equal(unknownKey.ok, false);
  assert.ok(unknownKey.problems.some((problem) => problem.includes('未知键')));
  const degradedCoauthor = validateFormationDeclaration({ formationId: 'coauthor', leadAuthor: {}, contributions: [] });
  assert.equal(degradedCoauthor.ok, false);
  assert.ok(degradedCoauthor.problems.some((problem) => problem.includes('contributions')));
  assert.equal(validateFormationDeclaration({ formationId: 'huddle' }).ok, false);
});

test('default formation and match criteria are readable, coauthor structure decides the formation', (t) => {
  const db = catalogDb(t);
  try {
    seedCatalog(db);
    const dvp = scenarioCatalogGet(db, 'dvp.produce')!;
    const listing = scenarioCatalogGet(db, 'listing.rerun-batch')!;
    assert.deepEqual(dvp.matchCriteria.apps, ['ec.dvp']);
    assert.deepEqual(dvp.matchCriteria.inputArtifacts, ['dvp_check_sheet', 'check_rule_sheet']);
    assert.equal(defaultFormationFor(dvp, dvpCoauthor), 'coauthor');
    assert.equal(defaultFormationFor(dvp), 'autonomous');
    assert.equal(defaultFormationFor(listing), 'autonomous');
    assert.equal(defaultFormationFor(listing, { ...dvpCoauthor, contributions: [] }), 'autonomous');

    formationDeclarationPut(db, {
      formationId: 'coauthor', scenarioId: 'dvp.produce', version: 1,
      declaration: { formationId: 'coauthor', leadAuthor: dvpCoauthor.leadAuthor, contributions: dvpCoauthor.contributions, independentReview: dvpCoauthor.independentReview },
      coauthorStructure: dvpCoauthor, createdAt: T0,
    });
    const stored = formationDeclarationGet(db, 'coauthor', 'dvp.produce');
    assert.ok(stored);
    assert.equal(stored.coauthorStructure!.contributions.length, 5);
    assert.throws(
      () => formationDeclarationPut(db, {
        formationId: 'coauthor', scenarioId: 'dvp.produce', version: 2,
        declaration: { formationId: 'coauthor', leadAuthor: {}, contributions: [] }, createdAt: T0,
      }),
      (error: unknown) => error instanceof PlatformError && error.code === 'FORMATION_DECLARATION_INVALID',
    );
  } finally {
    closeFixtureDb(db);
  }
});

test('unmatched run falls back to the app default formation with an annotation (SCN-04)', (t) => {
  const entries = SCENARIO_CATALOG_V1;
  const declared = matchScenarioInCatalog(entries, { appId: 'ec.dvp', inputArtifactTypes: [], declaredScenarioId: 'dvp.revise' });
  assert.equal(declared.match, 'declared');
  assert.equal(declared.scenario?.scenarioId, 'dvp.revise');
  assert.throws(() => matchScenarioInCatalog(entries, { appId: 'ec.listing', inputArtifactTypes: ['listing_output'] }),
    { code: 'SCENARIO_CLARIFICATION_REQUIRED' });
  const matched = matchScenarioInCatalog(entries, { appId: 'ec.listing', inputArtifactTypes: ['protocol_schedule_table'] });
  assert.equal(matched.match, 'matched');
  assert.equal(matched.scenario?.scenarioId, 'listing.produce');
  assert.throws(() => matchScenarioInCatalog(entries, { appId: 'ec.unknown', inputArtifactTypes: ['nope'], appDefaultScenarioId: 'participants.produce' }),
    { code: 'APP_SCENARIO_UNKNOWN' });
  const fallback = matchScenarioInCatalog(entries, { appId: 'ec.participants', inputArtifactTypes: ['nope'], appDefaultScenarioId: 'participants.produce' });
  assert.equal(fallback.match, 'default');
  assert.equal(fallback.annotation, 'SCENARIO_FALLBACK_DEFAULT');
  assert.equal(fallback.formation, 'autonomous');
  const noDefault = matchScenarioInCatalog(entries, { appId: 'ec.unknown', inputArtifactTypes: [] });
  assert.equal(noDefault.scenario, null);
  assert.equal(noDefault.formation, 'single-direct');
  assert.equal(noDefault.annotation, 'SCENARIO_FALLBACK_APP_DEFAULT');
});

test('required roles are a floor, allowed roles a ceiling, coauthor must not degrade (SCN-03)', (t) => {
  const dvp = SCENARIO_CATALOG_V1.find((entry) => entry.scenarioId === 'dvp.produce')!;
  const bounds = {
    requiredRoles: ['clinical.dm-programmer', 'clinical.qc'],
    allowedRoles: ['clinical.dm-programmer', 'clinical.dm', 'clinical.dbd', 'clinical.stats', 'clinical.medical', 'clinical.qc', 'clinical.dm-lead'],
    coauthorStructure: dvpCoauthor,
  };
  const ok = validateFormationRoles(dvp, ['clinical.dm-programmer', 'clinical.dm', 'clinical.qc'], bounds);
  assert.deepEqual(ok, { ok: true, problems: [] });
  const overCeiling = validateFormationRoles(dvp, ['clinical.dm-programmer', 'clinical.qc', 'clinical.pm'], bounds);
  assert.equal(overCeiling.ok, false);
  assert.ok(overCeiling.problems.some((problem) => problem.startsWith('SCENARIO_ROLE_NOT_ALLOWED')));
  const missingRequired = validateFormationRoles(dvp, ['clinical.dm-programmer', 'clinical.dm'], bounds);
  assert.ok(missingRequired.problems.some((problem) => problem.startsWith('SCENARIO_REQUIRED_ROLE_MISSING')));
  const degraded = validateFormationRoles(dvp, ['clinical.dm-programmer', 'clinical.qc'], bounds);
  assert.ok(degraded.problems.some((problem) => problem.startsWith('SCENARIO_COAUTHOR_DEGRADED')));
});

test('aggregate schema entry is idempotent and creates both scenario and policy tables', (t) => {
  const db = openFixtureDb(t);
  try {
    applyScenarioAutonomySchema(db);
    applyScenarioAutonomySchema(db);
    const tables = db.prepare(
      'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY table_name',
    ).all()
      .map((row) => String(row.name));
    assert.ok(tables.includes('scenario_catalog'));
    assert.ok(tables.includes('formation_declaration'));
    assert.ok(tables.includes('decision_policy'));
    scenarioCatalogPut(db, SCENARIO_CATALOG_V1[0]!, T0);
    assert.equal(scenarioCatalogGet(db, SCENARIO_CATALOG_V1[0]!.scenarioId)?.version, 1);
  } finally {
    closeFixtureDb(db);
  }
});
