/** 项目档案（PRJ-01/03/04/06）：版本化与旧版本保留、低置信只进草稿、新来源触发重抽、
 *  档案用途白名单。只经公开入口断言，不读库内部结构。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import {
  ARCHIVE_USAGE_PURPOSES,
  DEFAULT_CONFIDENCE_THRESHOLD,
  PROFILE_FIELD_KEYS,
  ProjectProfileStore,
  assertArchiveUsage,
  centerApplicabilityOf,
  confirmedProfileEligible,
  detectSourceRevisionChange,
  hasReliableSources,
  markLowConfidenceDraft,
  profileAppliesToCenter,
  profileFieldsEligible,
  reExtract,
  validateProfileFields,
  type ProfileFields,
  type ProjectProfileVersion,
  type SourceRevision,
} from '../src/project/profile.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const field = (value: string | null, confidence: number) => ({
  value,
  confidence,
  needsConfirmation: false,
  evidence: value === null ? [] : [{ kind: 'protocol' as const, locator: 'p.1', digest: 'digest-1' }],
});

/** 十字段全填的档案；overrides 只覆盖需要的键。 */
const fieldsWith = (overrides: Partial<ProfileFields> = {}): ProfileFields => {
  const base: Record<string, ReturnType<typeof field>> = {};
  for (const key of PROFILE_FIELD_KEYS) base[key] = field(`${key}-v1`, 0.95);
  return { ...base, ...overrides } as ProfileFields;
};

const sources = (protocolVersion: string, alsVersion: string): SourceRevision => ({
  protocolVersion,
  alsVersion,
});

const profileV1 = (overrides: Partial<ProjectProfileVersion> = {}): ProjectProfileVersion => ({
  projectId: 'prj-1',
  version: 1,
  status: 'draft',
  fields: fieldsWith(),
  sources: sources('proto-1', 'als-1'),
  createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

test('PRJ-01 档案十字段形状与证据可回溯校验', (t) => {
  const fields = validateProfileFields(fieldsWith());
  assert.equal(PROFILE_FIELD_KEYS.length, 10);
  assert.deepEqual(Object.keys(fields).sort(), [...PROFILE_FIELD_KEYS].sort());
  for (const key of PROFILE_FIELD_KEYS) {
    assert.equal(fields[key].value, `${key}-v1`);
    assert.equal(fields[key].evidence[0]?.locator, 'p.1');
  }
  // 有值但没有证据位置的字段必须被拒收（不可回溯）。
  assert.throws(
    () => validateProfileFields(fieldsWith({ phase: { ...field('phase-x', 0.9), evidence: [] } })),
    isPlatformError('PROJECT_PROFILE_INVALID'),
  );
  // 未经抽取的字段缺置信度形状同样拒收。
  assert.throws(
    () => validateProfileFields({ ...fieldsWith(), design: { value: 'x' } as never }),
    isPlatformError('PROJECT_PROFILE_INVALID'),
  );
});

test('PRJ-03 低置信与未知字段标待确认，整档案只进草稿', (t) => {
  const profile = profileV1({
    status: 'confirmed',
    fields: fieldsWith({
      phase: field('phase-2', 0.5),
      design: field(null, 0),
    }),
  });
  const drafted = markLowConfidenceDraft(profile);
  assert.equal(drafted.status, 'draft');
  assert.equal(drafted.fields.phase.needsConfirmation, true);
  assert.equal(drafted.fields.design.needsConfirmation, true);
  assert.equal(drafted.fields.therapeuticArea.needsConfirmation, false);
  // 阈值可调：把阈值降到 0.4 后 phase(0.5) 不再待确认，但未抽到的 design 仍待确认。
  const loose = markLowConfidenceDraft(profile, 0.4);
  assert.equal(loose.fields.phase.needsConfirmation, false);
  assert.equal(loose.fields.design.needsConfirmation, true);
  assert.equal(loose.status, 'draft');
  // 低置信草稿不参与绑定：用途门只放行白名单三种用途，草稿本身不再自称已确认。
  assert.equal(DEFAULT_CONFIDENCE_THRESHOLD, 0.8);
  // 非法阈值拒绝。
  assert.throws(() => markLowConfidenceDraft(profile, 1.5), isPlatformError('PROJECT_PROFILE_INVALID'));
});

test('PRJ-04 方案/ALS 新版本触发重抽，版本号 +1 且旧版本保留', (t) => {
  const oldRevision = sources('proto-1', 'als-1');
  assert.deepEqual(detectSourceRevisionChange(oldRevision, sources('proto-1', 'als-1')), {
    reExtractRequired: false,
    changedSources: [],
  });
  const protocolChanged = detectSourceRevisionChange(oldRevision, sources('proto-2', 'als-1'));
  assert.equal(protocolChanged.reExtractRequired, true);
  assert.deepEqual(protocolChanged.changedSources, ['protocol']);
  const alsChanged = detectSourceRevisionChange(oldRevision, sources('proto-1', 'als-2'));
  assert.deepEqual(alsChanged.changedSources, ['als']);

  const previous = profileV1();
  const previousSnapshot = JSON.stringify(previous);
  const next = reExtract(previous, sources('proto-2', 'als-1'), () => fieldsWith({
    protocolVersion: field('proto-2', 0.95),
  }));
  assert.equal(next.version, previous.version + 1);
  assert.equal(next.projectId, 'prj-1');
  assert.ok(next.sources);
  assert.equal(next.sources.protocolVersion, 'proto-2');
  assert.equal(next.status, 'draft');
  // 旧档案对象一字未改（保留旧修订）。
  assert.equal(JSON.stringify(previous), previousSnapshot);
  // 来源未变时不重抽：新档案版本号不应被无谓推进。
  assert.ok(previous.sources);
  assert.equal(detectSourceRevisionChange(previous.sources, previous.sources).reExtractRequired, false);
  // 重抽出的新档案里低置信字段自动待确认（PRJ-03 与 PRJ-04 联动）。
  const drafted = reExtract(previous, sources('proto-3', 'als-1'), () => fieldsWith({
    protocolVersion: field('proto-3', 0.5),
  }));
  assert.equal(drafted.fields.protocolVersion.needsConfirmation, true);

  // 落库后两个版本都在：旧版本仍可按版本号读回原值。
  const db = openFixtureDb(t);
  const store = new ProjectProfileStore(db);
  store.append(previous);
  store.append(next);
  assert.deepEqual(store.versions('prj-1'), [1, 2]);
  assert.equal(store.latest('prj-1')?.version, 2);
  assert.equal(store.get('prj-1', 1)?.fields.protocolVersion.value, 'protocolVersion-v1');
  // 同项目同版本号重复登记拒绝（版本只增不改）。
  assert.throws(() => store.append(previous), isPlatformError('PROJECT_PROFILE_VERSION_EXISTS'));
  closeFixtureDb(db);
});

test('PRJ-08 中心级版本：未声明不自动采用，两中心各钉不同版本', (t) => {
  // 未声明适用范围 = UNKNOWN，不再按「全中心全时点」自动采用。
  assert.equal(centerApplicabilityOf(profileV1(), 'center-a', '2026-06-01'), 'UNKNOWN');
  assert.equal(profileAppliesToCenter(profileV1(), 'center-a', '2026-06-01'), false);
  // 显式声明全部中心才放行。
  const allCenters = profileV1({ applicability: { centerIds: ['*'] } });
  assert.equal(centerApplicabilityOf(allCenters, 'center-b', '2030-01-01'), 'APPLICABLE');
  // 生效时点按闭区间判定。
  const dated = profileV1({ applicability: { effectiveFrom: '2026-06-01', effectiveTo: '2026-12-31' } });
  assert.equal(centerApplicabilityOf(dated, 'center-a', '2026-05-31'), 'NOT_APPLICABLE');
  assert.equal(centerApplicabilityOf(dated, 'center-a', '2026-12-31'), 'APPLICABLE');

  const db = openFixtureDb(t);
  const store = new ProjectProfileStore(db);
  // DMDBD-02：绑定只认已确认——旧正例改构造合法 confirmed（原断言不变），draft 拒例见 DMDBD 用例。
  const v1 = profileV1({ status: 'confirmed', applicability: { centerIds: ['center-a'] } });
  const v2 = profileV1({ version: 2, status: 'confirmed', applicability: { centerIds: ['center-b'] } });
  store.append(v1);
  store.append(v2);
  store.bindCenter('prj-1', 'center-a', 1, 'session:prj08', '2026-01-02T00:00:00.000Z');
  store.bindCenter('prj-1', 'center-b', 2, 'session:prj08', '2026-01-02T00:00:00.000Z');
  // 同一项目两个中心各引用不同方案版本，且都按各自版本判适用。
  assert.equal(store.forCenter('prj-1', 'center-a')?.version, 1);
  assert.equal(store.forCenter('prj-1', 'center-b')?.version, 2);
  assert.equal(centerApplicabilityOf(store.forCenter('prj-1', 'center-a')!, 'center-a', '2026-06-01'), 'APPLICABLE');
  assert.equal(centerApplicabilityOf(store.forCenter('prj-1', 'center-b')!, 'center-a', '2026-06-01'), 'NOT_APPLICABLE');
  // 未绑定的中心不回落最新版本。
  assert.equal(store.forCenter('prj-1', 'center-c'), undefined);
  // 绑定不存在的版本被拒。
  assert.throws(
    () => store.bindCenter('prj-1', 'center-c', 9, 'session:prj08', '2026-01-02T00:00:00.000Z'),
    isPlatformError('PROJECT_PROFILE_VERSION_NOT_FOUND'),
  );
  closeFixtureDb(db);
});

test('DMDBD-01/02 来源独立落库、草稿隔离与无合格省略', (t) => {
  const db = openFixtureDb(t);
  const store = new ProjectProfileStore(db);
  // 来源与字段值互不等：来源列登记真实来源修订，字段值只是档案抽取内容。
  store.append(profileV1({ status: 'confirmed', sources: sources('proto-9', 'als-9') }));
  const readBack = store.get('prj-1', 1);
  assert.deepEqual(readBack?.sources, { protocolVersion: 'proto-9', alsVersion: 'als-9' });
  assert.equal(readBack?.fields.protocolVersion.value, 'protocolVersion-v1');
  assert.equal(hasReliableSources(readBack!), true);
  // 新登记版本必须带严格非空的独立来源：缺来源拒收。
  const noSource = profileV1({ version: 3 });
  assert.throws(
    () => store.append({ ...noSource, sources: undefined }),
    isPlatformError('PROJECT_PROFILE_INVALID'),
  );
  // 草稿与已确认并存：latest 保留历史（含草稿），latestConfirmed 跳过草稿。
  store.append(profileV1({ version: 2 }));
  assert.equal(store.latest('prj-1')?.version, 2);
  assert.equal(store.latestConfirmed('prj-1')?.version, 1);
  // 草稿不可绑中心（DMDBD-02）。
  assert.throws(
    () => store.bindCenter('prj-1', 'center-d', 2, 'session:dmdbd', '2026-01-02T00:00:00.000Z'),
    isPlatformError('PROJECT_PROFILE_NOT_BINDABLE'),
  );
  // 无合格 confirmed：latestConfirmed 省略（undefined），不代用草稿或历史。
  assert.equal(store.latestConfirmed('prj-none'), undefined);
  closeFixtureDb(db);
});

test('DMDBD-02 latestConfirmed 防空白来源：keyset 游标回落 + hasReliableSources 统一 trim', (t) => {
  const db = openFixtureDb(t);
  const store = new ProjectProfileStore(db);
  // v1 合格 confirmed；v2 confirmed 但来源列非 NULL 夹空白（绕过 IS NOT NULL 过滤的形态）。
  store.append(profileV1({ status: 'confirmed' }));
  db.prepare("INSERT INTO project_profile(project_id, version, profile, confidence, status, created_at, applicability, source_protocol_version, source_als_version) VALUES (?,?,?,?,?,?,NULL,'   ','x')")
    .run('prj-1', 2, JSON.stringify(fieldsWith()), '{}', 'confirmed', '2026-01-02T00:00:00.000Z');
  // latestConfirmed 跳过空白行回落 v1：非 NULL 不再等于合格。
  assert.equal(store.latestConfirmed('prj-1')?.version, 1);
  // get/latest 读回空白来源行＝不可用（trim 口径）。
  const blank = store.get('prj-1', 2);
  assert.equal(blank?.status, 'confirmed');
  assert.equal(hasReliableSources(blank!), false);
  // 纯判定函数的 trim 口径：任意一侧纯空白即不可靠。
  assert.equal(hasReliableSources({ sources: { protocolVersion: '  ', alsVersion: 'x' } }), false);
  assert.equal(hasReliableSources({ sources: { protocolVersion: 'p', alsVersion: ' ' } }), false);
  // 全空白来源的 confirmed-only 项目：无合格，省略。
  db.prepare("INSERT INTO project_profile(project_id, version, profile, confidence, status, created_at, applicability, source_protocol_version, source_als_version) VALUES (?,?,?,?,?,?,NULL,'','')")
    .run('prj-blank', 1, JSON.stringify(fieldsWith()), '{}', 'confirmed', '2026-01-02T00:00:00.000Z');
  assert.equal(store.latestConfirmed('prj-blank'), undefined);
  closeFixtureDb(db);
});

test('DMDBD-01 资格门纯判定（无库定点）：非未知、≥0.8、无待确认、来源可靠缺一不可', (t) => {
  assert.equal(profileFieldsEligible(fieldsWith()), true);
  assert.equal(profileFieldsEligible(fieldsWith({ phase: field('phase-x', 0.8) })), true, '阈值边界 0.8 合格');
  assert.equal(profileFieldsEligible(fieldsWith({ phase: field('phase-x', 0.79) })), false, '低信不合格');
  assert.equal(profileFieldsEligible(fieldsWith({ design: field(null, 0.95) })), false, '未知不合格');
  assert.equal(
    profileFieldsEligible(fieldsWith({ therapeuticArea: { ...field('ta-x', 0.95), needsConfirmation: true } })),
    false,
    '待确认不合格',
  );
  assert.equal(confirmedProfileEligible({ status: 'confirmed', fields: fieldsWith(), sources: sources('p', 'a') }), true);
  assert.equal(confirmedProfileEligible({ status: 'draft', fields: fieldsWith(), sources: sources('p', 'a') }), false);
  assert.equal(confirmedProfileEligible({ status: 'confirmed', fields: fieldsWith(), sources: undefined }), false);
  assert.equal(
    confirmedProfileEligible({ status: 'confirmed', fields: fieldsWith(), sources: sources(' ', 'a') }),
    false,
    '纯空白来源不合格（双重门保留）',
  );
});

test('DMDBD-01 资格门落库（隔离夹具）：低信/未知/待确认 confirmed 拒收、草稿放行、历史误标行基线回落与绑定拒绝', (t) => {
  const db = openFixtureDb(t);
  const store = new ProjectProfileStore(db);
  // 纯判定函数口径：合格/不合格最小对照。
  assert.equal(confirmedProfileEligible({ status: 'confirmed', fields: fieldsWith(), sources: sources('p', 'a') }), true);
  assert.equal(confirmedProfileEligible({ status: 'draft', fields: fieldsWith(), sources: sources('p', 'a') }), false);
  assert.equal(confirmedProfileEligible({ status: 'confirmed', fields: fieldsWith(), sources: undefined }), false);
  assert.equal(profileFieldsEligible(fieldsWith({ phase: field('phase-x', 0.8) })), true, '阈值边界 0.8 合格（≥ 0.8）');
  // 合格 confirmed 正例照常入档、入基线。
  store.append(profileV1({ status: 'confirmed' }));
  assert.equal(store.latestConfirmed('prj-1')?.version, 1);
  // 低信（< 0.8）/未知（null）/待确认的 confirmed：入口显式拒收（不静默降级、不落库）。
  assert.throws(
    () => store.append(profileV1({
      version: 2, status: 'confirmed', fields: fieldsWith({ phase: field('phase-x', 0.79) }),
    })),
    isPlatformError('PROJECT_PROFILE_INVALID'),
  );
  assert.throws(
    () => store.append(profileV1({
      version: 2, status: 'confirmed', fields: fieldsWith({ design: field(null, 0.95) }),
    })),
    isPlatformError('PROJECT_PROFILE_INVALID'),
  );
  assert.throws(
    () => store.append(profileV1({
      version: 2,
      status: 'confirmed',
      fields: fieldsWith({ therapeuticArea: { ...field('ta-x', 0.95), needsConfirmation: true } }),
    })),
    isPlatformError('PROJECT_PROFILE_INVALID'),
  );
  assert.deepEqual(store.versions('prj-1'), [1], '拒收不落库');
  // 同形状以草稿入档放行（低信/未知/待确认整档 draft 口径）。
  store.append(profileV1({ version: 2, fields: fieldsWith({ phase: field('phase-x', 0.5) }) }));
  assert.equal(store.latest('prj-1')?.version, 2);
  assert.equal(store.latestConfirmed('prj-1')?.version, 1, '低信草稿不入新基线');
  // 历史误标行（低信 confirmed 已落库，旧误标不改写）：只在新基线与绑定时过滤。
  db.prepare(
    'INSERT INTO project_profile(project_id, version, profile, confidence, status, created_at, applicability, source_protocol_version, source_als_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    'prj-1', 3, JSON.stringify(fieldsWith({ phase: field('phase-legacy', 0.5) })), '{}',
    'confirmed', '2025-01-01T00:00:00.000Z', null, 'proto-0', 'als-0',
  );
  assert.deepEqual(store.versions('prj-1'), [1, 2, 3], '旧行保留不改写');
  assert.equal(store.get('prj-1', 3)?.fields.phase.value, 'phase-legacy', 'get 历史读取不受资格门影响');
  assert.equal(store.latestConfirmed('prj-1')?.version, 1, '低信误标行不入新基线，回落更早合格版');
  assert.throws(
    () => store.bindCenter('prj-1', 'center-x', 3, 'session:gate', '2026-01-02T00:00:00.000Z'),
    isPlatformError('PROJECT_PROFILE_NOT_BINDABLE'),
  );
  // 同项目全部误标：无合格省略，不代用。
  db.prepare(
    'INSERT INTO project_profile(project_id, version, profile, confidence, status, created_at, applicability, source_protocol_version, source_als_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    'prj-mis', 1, JSON.stringify(fieldsWith({ phase: field('phase-mis', 0.3) })), '{}',
    'confirmed', '2025-01-01T00:00:00.000Z', null, 'proto-0', 'als-0',
  );
  assert.equal(store.latestConfirmed('prj-mis'), undefined, '全误标项目无合格版本，省略不代用');
  closeFixtureDb(db);
});

test('PRJ-06 档案用途白名单：三通过一拒绝', (t) => {
  assert.equal(ARCHIVE_USAGE_PURPOSES.length, 3);
  assert.equal(assertArchiveUsage('binding-narrowing'), 'binding-narrowing');
  assert.equal(assertArchiveUsage('statistics'), 'statistics');
  assert.equal(assertArchiveUsage('usage-ledger'), 'usage-ledger');
  // 项目相似度检索与其他用途一律拒绝（档案不得用于这些目的）。
  assert.throws(() => assertArchiveUsage('project-similarity'), isPlatformError('PROJECT_PROFILE_USAGE_FORBIDDEN'));
  assert.throws(() => assertArchiveUsage('knowledge-partitioning'), isPlatformError('PROJECT_PROFILE_USAGE_FORBIDDEN'));
  assert.throws(() => assertArchiveUsage(''), isPlatformError('PROJECT_PROFILE_USAGE_FORBIDDEN'));
});
