// 部署批准目录机制（catalogue.ts）：目录内容在部署侧（仓库根 knowledge-catalogue.json），
// 平台包只提供严格解析、加载与精确判定。夹具全部为合成内容 + 临时目录，不读取 .runtime。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  abstractionDigest,
  apply,
  createCatalogueChecker,
  loadApprovedCatalogue,
  name,
  parseApprovedCatalogue,
  validateConfig,
} from '../src/catalogue.ts';
import { parseSafeCapture } from '../src/safety.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..');
const repoCataloguePath = join(repoRoot, 'knowledge-catalogue.json');

// 合成合法六字段抽象（通过 safety.ts 的形状校验），摘要由 abstractionDigest 计算。
const syntheticAbstraction = {
  applicability: ['synthetic scope'],
  method: 'synthetic method body for the catalogue checker test',
  validationStrategy: 'fixture equality check',
  limitations: ['synthetic limitation'],
  syntheticCases: [{ input: 'a', expected: 'b' }],
  version: '1.0.0',
};
assert.ok(parseSafeCapture({ schemaVersion: 1, idempotencyKey: '00000000-0000-4000-8000-000000000000', abstraction: syntheticAbstraction }),
  'fixture must satisfy safety.ts shape rules');

const tempDir = () => mkdtempSync(join(tmpdir(), 'pk-catalogue-'));
const writeCatalogue = (dir, entries, extra = {}) => {
  const file = join(dir, 'catalogue.json');
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, updatedAt: '2026-12-01', entries, ...extra }));
  return file;
};
const singleEntry = () => ({
  knowledgeId: 'synth.method',
  digest: abstractionDigest(syntheticAbstraction),
  topics: ['synth', 'demo'],
});

test('repo deployment catalogue parses to 29 entries with fields preserved verbatim', () => {
  const file = JSON.parse(readFileSync(repoCataloguePath, 'utf8'));
  const entries = parseApprovedCatalogue(file);
  assert.equal(entries.length, 29);
  assert.deepEqual(entries, file.entries);
  assert.equal(new Set(entries.map((entry) => entry.knowledgeId)).size, 29);
  assert.deepEqual([...new Set(entries.map((entry) => entry.pluginId))].sort(), ['dm-dvp', 'edc-build']);
  assert.ok(entries.every((entry) => typeof entry.reviewedAt === 'string' && typeof entry.reviewRef === 'string'));
});

test('createCatalogueChecker(loadApprovedCatalogue(tmp)) allows exact synthetic abstraction and rejects changes', () => {
  const root = tempDir();
  try {
    const file = writeCatalogue(root, [singleEntry()]);
    const checker = createCatalogueChecker(loadApprovedCatalogue(file));
    assert.equal(checker(syntheticAbstraction, ['synth', 'demo']), 'ALLOW');
    // topics 是允许键的一部分：换主题即使摘要命中也 REJECT。
    assert.equal(checker(syntheticAbstraction, ['synth']), 'REJECT');
    // 改动任一字段 → 摘要失配 → REJECT。
    for (const field of ['applicability', 'method', 'validationStrategy', 'limitations', 'syntheticCases', 'version']) {
      const changed = { ...syntheticAbstraction, [field]: field === 'syntheticCases' ? [{ input: 'a', expected: 'CHANGED' }] : 'CHANGED' };
      assert.equal(checker(changed, ['synth', 'demo']), 'REJECT', `changed ${field} must REJECT`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('negative catalogue shapes fail closed with field-only messages (no file body)', () => {
  const root = tempDir();
  try {
    const good = singleEntry();
    const cases = [
      { extra: { extra: 'LEAK-TOPLEVEL-MARKER' }, entries: [good], code: 'KNOWLEDGE_CATALOGUE_INVALID' },
      { entries: [{ ...good, digest: 'LEAK-DIGEST-MARKER' }], code: 'KNOWLEDGE_CATALOGUE_INVALID' },
      { entries: [good, { ...good, digest: abstractionDigest({ ...syntheticAbstraction, version: '1.0.1' }) }], code: 'KNOWLEDGE_CATALOGUE_INVALID' },
      { entries: [{ ...good, topics: Array.from({ length: 17 }, (_, i) => `t${i}`) }], code: 'KNOWLEDGE_CATALOGUE_INVALID' },
    ];
    for (const { entries, extra, code } of cases) {
      const file = writeCatalogue(root, entries, extra);
      assert.throws(() => loadApprovedCatalogue(file), (error) => {
        assert.match(error.message, new RegExp(`^${code}`));
        assert.ok(!error.message.includes('LEAK-'), `message must not contain file body: ${error.message}`);
        return true;
      });
    }
    // 损坏 JSON：错误信息不含文件正文。
    const broken = join(root, 'broken.json');
    writeFileSync(broken, '{ not json LEAK-JSON-MARKER');
    assert.throws(() => loadApprovedCatalogue(broken), (error) => {
      assert.match(error.message, /^KNOWLEDGE_CATALOGUE_INVALID/);
      assert.ok(!error.message.includes('LEAK-JSON-MARKER'));
      return true;
    });
    // 重复 knowledgeId 的错误信息不泄漏 id 本身。
    const dup = writeCatalogue(root, [good, good]);
    assert.throws(() => loadApprovedCatalogue(dup), (error) => {
      assert.match(error.message, /^KNOWLEDGE_CATALOGUE_INVALID/);
      assert.ok(!error.message.includes('synth.method'));
      return true;
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('loadApprovedCatalogue path errors: relative and missing file', () => {
  assert.throws(() => loadApprovedCatalogue('knowledge-catalogue.json'), /^Error: KNOWLEDGE_CATALOGUE_PATH_INVALID/);
  const root = tempDir();
  try {
    assert.throws(() => loadApprovedCatalogue(join(root, 'missing.json')), /^Error: KNOWLEDGE_CATALOGUE_UNREADABLE/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('validateConfig only accepts { path: <absolute> }', () => {
  const absolute = join(tmpdir(), 'somewhere', 'catalogue.json');
  assert.deepEqual(validateConfig({ path: absolute }), { path: absolute });
  assert.throws(() => validateConfig(undefined), /^Error: KNOWLEDGE_CATALOGUE_CONFIG_INVALID/);
  assert.throws(() => validateConfig({}), /^Error: KNOWLEDGE_CATALOGUE_CONFIG_INVALID/);
  assert.throws(() => validateConfig({ path: absolute, extra: true }), /^Error: KNOWLEDGE_CATALOGUE_CONFIG_INVALID/);
  assert.throws(() => validateConfig({ path: 'relative/catalogue.json' }), /^Error: KNOWLEDGE_CATALOGUE_CONFIG_INVALID/);
  assert.throws(() => validateConfig({ path: '' }), /^Error: KNOWLEDGE_CATALOGUE_CONFIG_INVALID/);
});

test('apply provides clinicalKnowledgeSafetyChecker and topic vocabulary from configured path and throws on bad config', () => {
  const root = tempDir();
  try {
    const file = writeCatalogue(root, [singleEntry()]);
    const provided = new Map();
    const ctx = { provide: (n, v) => { provided.set(n, v); } };
    apply(ctx, { path: file });
    const checker = provided.get('clinicalKnowledgeSafetyChecker');
    assert.equal(typeof checker, 'function');
    assert.equal(checker(syntheticAbstraction, ['synth', 'demo']), 'ALLOW');
    const vocabulary = provided.get('clinicalKnowledgeTopicVocabulary');
    assert.ok(vocabulary instanceof Set);
    assert.deepEqual([...vocabulary].sort(), ['demo', 'synth']);
    assert.throws(() => apply(ctx, { path: join(root, 'missing.json') }), /^Error: KNOWLEDGE_CATALOGUE_UNREADABLE/);
    assert.throws(() => apply(ctx, { noPath: true }), /^Error: KNOWLEDGE_CATALOGUE_CONFIG_INVALID/);
    assert.throws(() => apply(ctx, undefined), /^Error: KNOWLEDGE_CATALOGUE_CONFIG_INVALID/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('bundle identity is unchanged', () => {
  assert.equal(name, 'ec-platform-knowledge-catalogue');
});
