// 文档代际门禁（ENG-02）自测：全部用合成夹具，不读仓库 docs/ 工作区，不执行仓库级门禁。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyToDocText,
  checkDocText,
  expectedAnnotation,
  expectedChineseNote,
  loadRegistry,
  verifyRegistry,
} from './doc-generational-gate.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'doc-generational-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file, content) => {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  const putRegistry = (docs, overrides = {}) => {
    put('scripts/doc-generational-registry.json', JSON.stringify({
      schema: 'dsh.doc-generational-registry/1',
      updatedAt: '2026-12-15',
      entry: { file: 'clinical-doc/01-系统架构设计.md', name: '01-系统架构设计.md' },
      docs,
      ...overrides,
    }));
  };
  // 合规文档：标题 + 中文说明行 + doc-generation 锚 + 机器代际标注。
  const goodDoc = (generation) => [
    '# 旧架构',
    '',
    '> **代际标注（2026-12-09，ENG-02）**：本文是历史架构文档，已被现行架构取代；现行架构单一入口：[架构](clinical-doc/01-系统架构设计.md)。',
    `<!-- doc-generation: role=superseded; generation=${generation.slice(1)}; entry=clinical-doc/01-系统架构设计.md -->`,
    expectedAnnotation(generation),
    '',
    '正文',
  ].join('\n');
  return { root, put, putRegistry, goodDoc };
}

test('约定机器标注格式：代次、现行入口文件名与相对路径逐字落位', () => {
  assert.equal(expectedAnnotation('G1'), '<!-- 代际：G1；已由 01-系统架构设计.md 取代；现行入口：clinical-doc/01-系统架构设计.md -->');
  assert.ok(expectedChineseNote().includes('代际标注') && expectedChineseNote().includes('clinical-doc/01-系统架构设计.md'));
});

test('checkDocText：合规通过；缺标注、代次不符、缺说明行、无标题各自失败并给出问题', () => {
  const meta = { file: 'OLD.md', generation: 'G2' };
  assert.equal(checkDocText(fixtureStubGood(), meta).ok, true);

  const noAnnotation = fixtureStubGood().replace(expectedAnnotation('G2') + '\n', '');
  const missing = checkDocText(noAnnotation, meta);
  assert.equal(missing.ok, false);
  assert.ok(missing.problems.some((problem) => problem.includes('缺少代际标注')), '缺标注应提示缺少代际标注');

  const wrongGeneration = checkDocText(fixtureStubGood().replace('代际：G2', '代际：G9'), meta);
  assert.equal(wrongGeneration.ok, false, '代次不符应失败');

  const noNote = ['# 旧架构', '', expectedAnnotation('G2'), '', '正文'].join('\n');
  const missingNote = checkDocText(noNote, meta);
  assert.equal(missingNote.ok, false);
  assert.ok(missingNote.problems.some((problem) => problem.includes('中文说明行')), '缺说明行应提示中文说明行');

  const noTitle = [expectedAnnotation('G2'), '正文'].join('\n');
  assert.ok(checkDocText(noTitle, meta).problems.some((problem) => problem.includes('一级标题')));
});

/** 测试内共用的最小合规正文（与夹具 goodDoc 等价，便于各用例独立变异）。 */
function fixtureStubGood() {
  return ['# 旧架构', '', '> **代际标注（2026-12-09，ENG-02）**：已被现行架构取代；现行入口见 [架构](clinical-doc/01-系统架构设计.md)。', '<!-- doc-generation: role=superseded; generation=2; entry=clinical-doc/01-系统架构设计.md -->', expectedAnnotation('G2'), '', '正文'].join('\n');
}

test('applyToDocText：锚后插入、幂等、无锚回退、缺说明行先补说明行', () => {
  // 有 doc-generation 锚：插在锚后。
  const anchored = ['# 旧架构', '', '> **代际标注（2026-12-09，ENG-02）**：现行入口见 [架构](clinical-doc/01-系统架构设计.md)。', '<!-- doc-generation: role=superseded; generation=1; entry=clinical-doc/01-系统架构设计.md -->', '', '正文'].join('\n');
  const first = applyToDocText(anchored, 'G1');
  assert.equal(first.changed, true);
  const lines = first.text.split('\n');
  assert.equal(lines[4], expectedAnnotation('G1'), '新标注应紧跟 doc-generation 锚之后');
  // 幂等：再次 apply 不变。
  const second = applyToDocText(first.text, 'G1');
  assert.equal(second.changed, false);
  assert.equal(second.text, first.text);

  // 无锚：插到标题下说明行之后。
  const anchorless = ['# 旧架构', '', '> **代际标注**：现行入口见 [架构](clinical-doc/01-系统架构设计.md)。', '', '正文'].join('\n');
  const fallback = applyToDocText(anchorless, 'G3');
  assert.equal(fallback.text.split('\n')[3], expectedAnnotation('G3'));

  // 说明行缺失：先补说明行，再补机器标注。
  const bare = ['# 旧架构', '', '正文'].join('\n');
  const patched = applyToDocText(bare, 'G4');
  const patchedLines = patched.text.split('\n');
  assert.ok(hasValidNoteShape(patchedLines[2]), '标题下第一段应补中文说明行');
  assert.equal(patchedLines[3], expectedAnnotation('G4'), '机器标注应紧随说明行');
  assert.equal(applyToDocText(patched.text, 'G4').changed, false, '补齐后再次 apply 应幂等');
});

function hasValidNoteShape(line) {
  return Boolean(line) && line.includes('代际') && line.includes('clinical-doc/01-系统架构设计.md');
}

test('loadRegistry：缺文件、坏 JSON、schema 不符、缺 docs、条目缺 generation 各自失败', (t) => {
  const f = fixture(t);
  const missing = loadRegistry(f.root);
  assert.equal(missing.ok, false);
  assert.ok(missing.problems.some((problem) => problem.includes('登记表缺失')));

  f.put('scripts/doc-generational-registry.json', '{');
  assert.ok(loadRegistry(f.root).problems.some((problem) => problem.includes('JSON 无效')));

  f.putRegistry([{ file: 'A.md', generation: 'G1' }], { schema: 'other/1' });
  assert.ok(loadRegistry(f.root).problems.some((problem) => problem.includes('schema 不符')));

  f.put('scripts/doc-generational-registry.json', JSON.stringify({ schema: 'dsh.doc-generational-registry/1' }));
  assert.ok(loadRegistry(f.root).problems.some((problem) => problem.includes('docs 数组')));

  f.putRegistry([{ file: 'A.md', generation: '1代' }]);
  assert.ok(loadRegistry(f.root).problems.some((problem) => problem.includes('generation')));

  f.putRegistry([{ file: 'A.md', generation: 'G1' }]);
  assert.equal(loadRegistry(f.root).ok, true);
});

test('verifyRegistry：合规夹具整体通过；单份缺标注、文件缺失、入口缺失、登记表缺失各自失败', (t) => {
  const f = fixture(t);
  f.putRegistry([{ file: 'OLD-A.md', generation: 'G1' }, { file: 'OLD-B.md', generation: 'G4' }]);
  f.put('docs/clinical-doc/01-系统架构设计.md', '# 架构\n\n2.2 开发定稿\n');
  f.put('docs/OLD-A.md', f.goodDoc('G1'));
  f.put('docs/OLD-B.md', f.goodDoc('G4'));
  const good = verifyRegistry(f.root);
  assert.equal(good.ok, true);
  assert.equal(good.report.checked, 2);

  f.put('docs/OLD-B.md', f.goodDoc('G4').replace(expectedAnnotation('G4') + '\n', ''));
  const bad = verifyRegistry(f.root);
  assert.equal(bad.ok, false);
  assert.ok(bad.report.results.find((result) => result.file === 'OLD-B.md')?.problems.some((problem) => problem.includes('缺少代际标注')));

  f.putRegistry([{ file: 'GONE.md', generation: 'G1' }]);
  const gone = verifyRegistry(f.root);
  assert.equal(gone.ok, false);
  assert.deepEqual(gone.report.results.find((result) => result.file === 'GONE.md')?.problems, ['文件不存在']);

  f.putRegistry([{ file: 'OLD-A.md', generation: 'G1' }]);
  f.put('docs/OLD-A.md', f.goodDoc('G1'));
  assert.equal(verifyRegistry(f.root, { exists: (path) => !String(path).includes('01-系统架构设计.md') && existsSyncLike(path) }).ok, false, '现行入口缺失应失败');

  const emptyRoot = mkdtempSync(join(tmpdir(), 'doc-generational-gate-empty-'));
  t.after(() => rmSync(emptyRoot, { recursive: true, force: true }));
  const noRegistry = verifyRegistry(emptyRoot);
  assert.equal(noRegistry.ok, false);
  assert.ok(noRegistry.report.problems.some((problem) => problem.includes('登记表缺失')));
  assert.equal(noRegistry.report.checked, 0);
});

function existsSyncLike() {
  return true;
}
