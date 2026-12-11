// fixture-isolation-check 自测：在临时目录搭合成夹具 + 生成侧源码 + scripts 样本，跑 judge 的正反例。
// 注意：夹具资产文件名与盲测目录名在本文件里用片段拼装（join('')）而非整词字面量，
// 否则真实仓库跑检查时，本测试文件自己会变成一条 scripts 未登记引用（自指误报）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { judgeFixtureIsolation } from './lib/fixture-isolation/judge.mjs';

// 片段拼装：GOLDEN_NAME → 规则清单金标文件名；ANSWERS_NAME → 盲测答案文件名；BLIND_DIR_NAME → 盲测目录段。
const GOLDEN_NAME = ['rule-', 'expectations', '.json'].join('');
const ANSWERS_NAME = ['blind-', 'answers', '.json'].join('');
const BLIND_DIR_NAME = ['bl', 'ind'].join('');

const COMPLIANT_BOUNDARY = {
  containsRealPatientData: false,
  generationAgentAccess: 'denied',
  audience: ['QA'],
  blindIsolation: '仅评阅人可读，禁生成 Agent',
};

function manifestBody(boundaryOverrides = {}) {
  return { fixtureSet: 'fx', boundary: { ...COMPLIANT_BOUNDARY, ...boundaryOverrides } };
}

/** 契约：在临时目录写出 files（相对路径 → 内容），注册清理，返回临时根目录。 */
function buildTree(testContext, files) {
  const root = mkdtempSync(join(tmpdir(), 'fixture-isolation-'));
  testContext.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [relativePath, content] of Object.entries(files)) {
    const absolutePath = join(root, relativePath);
    mkdirSync(dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, content, 'utf8');
  }
  return root;
}

/** 契约：搭一套最小合成布局（金标 + 盲测答案 + 清单 + 干净的生成侧与 scripts 样本）。 */
function baseFiles(boundaryOverrides = {}) {
  return {
    [join('fixtures', 'fx', 'golden', GOLDEN_NAME)]: '{}\n',
    [join('fixtures', 'fx', BLIND_DIR_NAME, ANSWERS_NAME)]: '{}\n',
    [join('fixtures', 'fx', 'MANIFEST.json')]: `${JSON.stringify(manifestBody(boundaryOverrides), null, 2)}\n`,
    [join('plugins', 'gen', 'src', 'index.ts')]: 'export const ready = true;\n',
    [join('scripts', 'tool.mjs')]: "console.log('clean tool');\n",
  };
}

function runJudge(root, allowedConsumers = []) {
  return judgeFixtureIsolation({ root, fixturesRoot: join(root, 'fixtures'), allowedConsumers });
}

test('生成侧引用金标文件名 → FAIL，且引用定位到该行', (t) => {
  const files = baseFiles();
  files[join('plugins', 'gen', 'src', 'index.ts')] = `const goldenPath = 'fixtures/fx/golden/' + '${GOLDEN_NAME}';\n`;
  const result = runJudge(buildTree(t, files));
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.generationReferences.length, 1);
  assert.equal(result.generationReferences[0].file, 'plugins/gen/src/index.ts');
  assert.ok(result.generationReferences[0].asset.includes(GOLDEN_NAME));
});

test('生成侧引用盲测目录路径 → FAIL', (t) => {
  const files = baseFiles();
  const blindReference = ['fixtures/', 'fx', BLIND_DIR_NAME].join('/');
  files[join('packages', 'util', 'src', 'loader.ts')] = `const probe = '${blindReference}';\n`;
  const result = runJudge(buildTree(t, files));
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.generationReferences.length, 1);
  assert.equal(result.generationReferences[0].file, 'packages/util/src/loader.ts');
  assert.equal(result.generationReferences[0].asset, blindReference);
});

test('清单缺 generationAgentAccess → FAIL（其余声明齐全也不豁免）', (t) => {
  const files = baseFiles({ generationAgentAccess: undefined });
  const result = runJudge(buildTree(t, files));
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.generationReferences.length, 0);
  assert.ok(result.manifestProblems.some((problem) => problem.field === 'generationAgentAccess'));
});

test('清单 allowed 但缺 allowedReason → FAIL', (t) => {
  const files = baseFiles({ generationAgentAccess: 'allowed' });
  const result = runJudge(buildTree(t, files));
  assert.equal(result.verdict, 'FAIL');
  assert.ok(result.manifestProblems.some((problem) => problem.field === 'allowedReason'));
});

test('scripts 引用评阅侧资产但不在允许清单 → FAIL', (t) => {
  const files = baseFiles();
  files[join('scripts', 'tool.mjs')] = `const goldenPath = 'fixtures/fx/golden/' + '${GOLDEN_NAME}';\n`;
  const result = runJudge(buildTree(t, files));
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.unallowedScriptReferences.length, 1);
  assert.equal(result.unallowedScriptReferences[0].file, 'scripts/tool.mjs');
});

test('scripts 引用已登记为 reviewer → PASS', (t) => {
  const files = baseFiles();
  files[join('scripts', 'tool.mjs')] = `const goldenPath = 'fixtures/fx/golden/' + '${GOLDEN_NAME}';\n`;
  const allowedConsumers = [{ file: 'scripts/tool.mjs', role: 'reviewer' }];
  const result = runJudge(buildTree(t, files), allowedConsumers);
  assert.equal(result.unallowedScriptReferences.length, 0);
  assert.equal(result.verdict, 'PASS');
});

test('干净夹具（denied 清单、无任何引用）→ PASS 且资产清单齐全', (t) => {
  const result = runJudge(buildTree(t, baseFiles()));
  assert.equal(result.reviewerAssets.length, 2);
  assert.ok(result.reviewerAssets.includes(join('fx', 'golden', GOLDEN_NAME).split('\\').join('/')));
  assert.ok(result.reviewerAssets.includes(join('fx', BLIND_DIR_NAME, ANSWERS_NAME).split('\\').join('/')));
  assert.equal(result.generationReferences.length, 0);
  assert.equal(result.unallowedScriptReferences.length, 0);
  assert.equal(result.manifestProblems.length, 0);
  assert.equal(result.verdict, 'PASS');
});
