// M6/D08 零残留反向回归（静态核对；不连 PG）：
// 旧镜像/旧检索在线回退/控制面旧门禁/重复主题常量/固定主题组常量等已删除实现不得再出现在生产代码与数据里。
// 历史说明、离线迁移映射与禁止回归测试可保留；本测试只检查生产源码与已发布数据面。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(resolve(repoRoot, rel), 'utf8');

test('D04 旧镜像模块与调用入口已删除（零残留）', () => {
  assert.equal(existsSync(resolve(repoRoot, 'packages/platform-knowledge/src/unified/legacy-mirror.ts')), false);
  for (const rel of [
    'packages/platform-knowledge/src/unified/store.ts',
    'packages/platform-knowledge/src/unified/runtime.ts',
    'packages/platform-knowledge/src/service.ts',
  ]) {
    const text = read(rel);
    for (const marker of ['legacy-mirror', 'mirrorUnifiedEntryToLegacy', 'mirrorUnifiedStateToLegacy', 'mirrorBestEffort', 'mirrorFailureCount']) {
      assert.equal(text.includes(marker), false, `${rel} 不得再包含旧镜像标记 ${marker}`);
    }
  }
});

test('D04 pg/snapshot-readonly 在线回退（无指针回落旧库活库 ACTIVE）已删除', () => {
  const text = read('packages/platform-knowledge/src/pg/snapshot-readonly.ts');
  assert.equal(text.includes('ORDER BY CASE r.scope'), false, '旧库活库 ACTIVE 查询已删除');
  assert.equal(text.includes("const columns = new Set("), false, '活库列探测回退已删除');
  assert.match(text, /无发布指针时不再回退旧库活库 ACTIVE/, '保留删除说明');
});

test('D04 插件统一适配层存在且插件工具不再回退旧快照检索', () => {
  const adapter = read('packages/platform-knowledge/src/unified/plugin-adapter.ts');
  assert.match(adapter, /export function searchUnifiedForPlugin/);
  assert.match(adapter, /source: 'unified'/);
  const cordis = read('packages/platform-knowledge/src/cordis.ts');
  const block = cordis.slice(cordis.indexOf('export function searchPluginPinned('), cordis.indexOf('export interface KnowledgeServiceCredentialConfig'));
  assert.match(block, /unifiedPluginSearch/);
  assert.equal(block.includes('searchPinnedForRun'), false, '插件固定消费不再调用旧 searchPinnedForRun');
});

test('D06 控制面旧门禁模块/开关/审计标记零残留', () => {
  for (const rel of [
    'packages/platform-control/src/knowledge-retrieval-gate.ts',
    'packages/platform-control/src/knowledge-capture-gate.ts',
  ]) {
    assert.equal(existsSync(resolve(repoRoot, rel)), false, `${rel} 必须已删除`);
  }
  for (const rel of [
    'packages/platform-control/src/config.ts',
    'packages/platform-control/src/bootstrap.ts',
    'packages/platform-control/src/service.ts',
    'packages/platform-control/src/scenarios/scenario-schema.ts',
    'packages/platform-control/src/scenarios/scenarios.v1.ts',
    'packages/platform-control/src/scenarios/templates.v1.ts',
  ]) {
    const text = read(rel);
    for (const marker of [
      'knowledgeRetrievalGate', 'knowledgeCaptureGate', 'knowledgeDecisionClosure', 'retrievalGate', 'captureGate',
      'knowledge-retrieval-gate', 'knowledge-capture-gate',
      'RUN_KNOWLEDGE_RETRIEVAL_GATE', 'RUN_KNOWLEDGE_CAPTURE_GATE', 'RUN_KNOWLEDGE_DECISION_CLOSURE_GATE',
    ]) {
      assert.equal(text.includes(marker), false, `${rel} 不得再包含旧门禁标记 ${marker}`);
    }
  }
});

test('D06/D07 DVP 写前检索次数门禁与固定角色 JSON 契约零残留', () => {
  assert.equal(existsSync(resolve(repoRoot, 'plugins/dm-dvp/src/retrieval-gate.ts')), false);
  const worker = read('packages/platform-control/src/worker.ts');
  assert.equal(worker.includes('clinical-role-judgment/1'), false, '固定角色 JSON 契约已删除');
  const judgment = read('packages/platform-knowledge/src/clinicalRoleJudgment.ts');
  assert.equal(/MAX_ROLES|MAX_CLAIMS|\b16\b.*\b64\b/.test(judgment), false, '固定 16/64/16 数量截断已删除');
});

test('D07 方法主题分组为数据面单一来源（代码无重复常量）', () => {
  const dvpSeedsSource = read('plugins/dm-dvp/src/knowledge-seeds.ts');
  assert.equal(dvpSeedsSource.includes("['template', 'firewhen', 'protocol', 'uat', 'cases']"), false, 'DVP 不再硬编码 5 组主题');
  assert.match(dvpSeedsSource, /taxonomy\?\.topicGroups/);
  const dvpManifest = JSON.parse(read('plugins/dm-dvp/knowledge/manifest.json'));
  assert.deepEqual(Object.keys(dvpManifest.taxonomy.topicGroups), ['template', 'firewhen', 'protocol', 'uat', 'cases']);
  for (const topics of Object.values(dvpManifest.taxonomy.topicGroups)) {
    for (const topic of topics) assert.ok(dvpManifest.taxonomy.topics.includes(topic), `DVP 主题组主题 ${topic} 须在 taxonomy.topics 声明`);
  }
  const listingSource = read('plugins/dm-listing/src/scenario-methods.ts');
  assert.equal(listingSource.includes("['intake','manual','medical','pk','pk-be','pk-sad-mad']"), false, 'Listing 不再硬编码主题枚举');
  assert.match(listingSource, /taxonomy\?\.topicGroups/);
  const listingManifest = JSON.parse(read('plugins/dm-listing/knowledge/manifest.json'));
  assert.deepEqual(Object.keys(listingManifest.taxonomy.topicGroups), ['intake', 'manual', 'medical', 'pk', 'pk-be', 'pk-sad-mad']);
  for (const topics of Object.values(listingManifest.taxonomy.topicGroups)) {
    for (const topic of topics) assert.ok(listingManifest.taxonomy.topics.includes(topic), `Listing 主题组主题 ${topic} 须在 taxonomy.topics 声明`);
  }
});

test('D07 应用交付规格 + 校验器引用数据面就位（替代固定输出契约）', () => {
  for (const [rel, specId] of [
    ['plugins/dm-dvp/knowledge/manifest.json', 'dm-dvp.delivery'],
    ['plugins/dm-listing/knowledge/manifest.json', 'dm-listing.delivery'],
  ]) {
    const manifest = JSON.parse(read(rel));
    assert.equal(manifest.artifactSpec?.specId, specId, `${rel} 声明 artifactSpec`);
    assert.ok(Array.isArray(manifest.artifactSpec.requirements) && manifest.artifactSpec.requirements.some((item) => item.key === true));
    assert.ok(Array.isArray(manifest.artifactSpec.validatorRefs) && manifest.artifactSpec.validatorRefs.length > 0);
  }
});
