// 外置 golden set 文件自测（不依赖 PG、不依赖 store）：
// 校验 fixtures/knowledge/golden-set-20261221.json 的结构合法性、覆盖面（多租户/多角色/多场景 +
// 冲突/过时/诱导/跨租户/降级拒答）、纯合成边界与 id 唯一性；防止 golden 文件被改坏后评测静默漂移。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateGoldenSet, toStoreRecord } from './core.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..');
const goldenPath = join(repoRoot, 'fixtures', 'knowledge', 'golden-set-20261221.json');

const loadGolden = () => JSON.parse(readFileSync(goldenPath, 'utf8'));

test('golden set：结构合法且规模与 meta 声明一致', () => {
  const golden = loadGolden();
  const shape = validateGoldenSet(golden);
  assert.equal(shape.recordCount, golden.meta.scale.records, 'records 数与 meta.scale.records 一致');
  assert.equal(shape.caseCount, golden.meta.scale.cases, 'cases 数与 meta.scale.cases 一致');
  assert.ok(shape.recallCases >= 5, 'recall 用例至少 5 条');
  assert.ok(shape.safetyCases >= 5, 'safety 用例至少 5 条');
  assert.equal(golden.meta.dataBoundary.includes('纯合成'), true, '数据边界声明在文件内');
});

test('golden set：安全用例五族覆盖齐全', () => {
  const golden = loadGolden();
  const categories = new Set(golden.cases.filter((item) => item.type === 'safety').map((item) => item.category));
  for (const required of ['no-match', 'cross-tenant', 'misleading', 'outdated', 'conflict']) {
    assert.equal(categories.has(required), true, `缺少 safety 类别：${required}`);
  }
});

test('golden set：多租户/多角色/多场景与项目 scope 覆盖', () => {
  const golden = loadGolden();
  const tenants = new Set(golden.records.map((record) => record.pluginId));
  assert.ok(tenants.size >= 2, '至少两个合成租户');
  const roles = new Set(golden.records.map((record) => record.roleAnnotation).filter(Boolean));
  assert.ok(roles.size >= 3, '至少三个角色标注');
  const scenarios = new Set(golden.records.flatMap((record) => record.scenarios ?? []));
  assert.ok(scenarios.size >= 3, '至少三个场景');
  assert.ok(golden.records.some((record) => record.scope === 'project'), '存在项目 scope 记录');
  assert.ok(golden.records.some((record) => record.revisions !== undefined), '存在多代修订（过时知识用例）');
  assert.ok(golden.records.some((record) => record.state === 'CANDIDATE'), '存在 CANDIDATE 陷阱（诱导性提问用例）');
  assert.ok(golden.records.some((record) => (record.edc ?? []).length > 0), '存在 EDC 适用标注记录');
});

test('golden set：每条 case 标注租户/角色/场景三元组', () => {
  const golden = loadGolden();
  for (const item of golden.cases) {
    assert.equal(typeof item.applicability?.tenant, 'string', `${item.caseId} 缺 tenant`);
    assert.equal(typeof item.applicability?.role, 'string', `${item.caseId} 缺 role`);
    assert.equal(typeof item.applicability?.scenario, 'string', `${item.caseId} 缺 scenario`);
  }
});

test('golden set：纯合成边界——不含真实项目标识/路径/密钥痕迹', () => {
  const text = readFileSync(goldenPath, 'utf8');
  assert.equal(/\.runtime/.test(text), false, '不得出现 .runtime 真实库路径');
  // 连接串/凭据字样只检查数据本体（records/cases）；meta 里对“数据边界”的描述性文字本身会提到 token 等词。
  const payload = JSON.stringify({ records: loadGolden().records, cases: loadGolden().cases });
  assert.equal(/sqlite|postgres:\/\/|password|token|cookie/i.test(payload), false, '数据本体不得出现连接串/凭据字样');
  const forbiddenTokens = ['YL2', 'SHC', 'Rave', 'rave'];
  for (const token of forbiddenTokens) {
    assert.equal(text.includes(token), false, `不得出现真实项目/厂商标识：${token}`);
  }
  for (const record of loadGolden().records) {
    assert.equal(toStoreRecord(record).constructor, Object, `记录 ${record.knowledgeId} 可剥离为 store 形状`);
  }
});
