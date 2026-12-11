// 直连脚本清单自测：只用临时目录与合成片段构造正反例，不读真实插件脚本，也不输出任何脚本原文。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classifyScript, collectRuntimeFiles, listTrackedScripts, scanDirectScripts } from './lib/direct-scripts/scan.mjs';
import { judgeDirectScripts } from './lib/direct-scripts/judge.mjs';

/** 在临时目录里铺一套 plugins 树，返回扫描根。 */
function scanFixture(t, files) {
  const root = mkdtempSync(path.join(tmpdir(), 'direct-scripts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  return root;
}

test('classifyScript 对生产地址特征给出真值', (t) => {
  const features = [
    'const host = "203.0.113.10";',
    'const url = "jdbc:postgresql://db.example.internal/app";',
    'const cfg = { dataSource: "prod" };',
    'const conn = "Server=prod-db;Database=demo;";',
  ];
  for (const feature of features) {
    assert.deepEqual(classifyScript(feature), { hasProductionAddress: true, hasDeleteStatement: false }, feature);
  }
});

test('classifyScript 对删除语句给出真值，干净片段两项均为假', (t) => {
  assert.deepEqual(classifyScript('run("DELETE FROM DEMO_TABLE WHERE id = 1");'), {
    hasProductionAddress: false,
    hasDeleteStatement: true,
  });
  assert.deepEqual(classifyScript('export const main = async () => console.log("clean");'), {
    hasProductionAddress: false,
    hasDeleteStatement: false,
  });
});

test('listTrackedScripts 的清单来源可注入', () => {
  const injected = (root, group) => [`plugins/${group}/scripts/injected.mts`];
  assert.deepEqual(listTrackedScripts('/root', 'demo', { listFiles: injected }), ['plugins/demo/scripts/injected.mts']);
});

test('scanDirectScripts 组合清单与分类且不含原文', (t) => {
  const root = scanFixture(t, {
    'plugins/demo/scripts/a.mts': 'const host = "203.0.113.10";\n',
    'plugins/demo/scripts/b.mts': 'export {};\n',
    'plugins/other/scripts/c.mjs': 'run("DELETE FROM DEMO_TABLE");\n',
  });
  const injected = (fixtureRoot, group) => {
    if (group === 'demo') return ['plugins/demo/scripts/a.mts', 'plugins/demo/scripts/b.mts'];
    if (group === 'other') return ['plugins/other/scripts/c.mjs'];
    return [];
  };
  const entries = scanDirectScripts(root, { listScripts: injected });
  assert.deepEqual(entries, [
    { file: 'plugins/demo/scripts/a.mts', extension: '.mts', hasProductionAddress: true, hasDeleteStatement: false },
    { file: 'plugins/demo/scripts/b.mts', extension: '.mts', hasProductionAddress: false, hasDeleteStatement: false },
    { file: 'plugins/other/scripts/c.mjs', extension: '.mjs', hasProductionAddress: false, hasDeleteStatement: true },
  ]);
  assert.deepEqual(
    entries.filter((entry) => Object.keys(entry).some((key) => ['text', 'content', 'source'].includes(key))),
    [],
  );
});

test('collectRuntimeFiles 识别发布白名单覆盖与 build.mjs 引用', (t) => {
  const files = {
    'plugins/demo/package.json': JSON.stringify({ name: 'demo', files: ['lib', 'knowledge'] }),
    'plugins/demo/build.mjs': "await build({ entryPoints: ['scripts/pinned.mts'] });",
  };
  const root = scanFixture(t, files);
  const scriptFiles = ['plugins/demo/scripts/loose.mts', 'plugins/demo/scripts/pinned.mts'];
  assert.deepEqual(collectRuntimeFiles(root, scriptFiles), ['plugins/demo/scripts/pinned.mts']);
});

test('collectRuntimeFiles 对 files 含 scripts 的插件判全部脚本可达', (t) => {
  const root = scanFixture(t, {
    'plugins/demo/package.json': JSON.stringify({ name: 'demo', files: ['scripts'] }),
  });
  const scriptFiles = ['plugins/demo/scripts/a.mts', 'plugins/demo/scripts/b.mts'];
  assert.deepEqual(collectRuntimeFiles(root, scriptFiles), scriptFiles);
});

test('扫描与清单一致且无运行路径时判定通过', () => {
  const scanResult = [
    { file: 'plugins/demo/scripts/a.mts', extension: '.mts', hasProductionAddress: true, hasDeleteStatement: false },
    { file: 'plugins/demo/scripts/b.mts', extension: '.mts', hasProductionAddress: false, hasDeleteStatement: false },
  ];
  const registry = scanResult.map((entry) => ({ ...entry, disposition: 'controlled-pending-removal' }));
  const { verdict, problems } = judgeDirectScripts(scanResult, registry, { reachableFiles: [] });
  assert.equal(verdict, 'PASS');
  assert.deepEqual(problems, []);
});

test('清单外新增脚本判定失败', () => {
  const scanResult = [
    { file: 'plugins/demo/scripts/known.mts', extension: '.mts', hasProductionAddress: false, hasDeleteStatement: false },
    { file: 'plugins/demo/scripts/new.mts', extension: '.mts', hasProductionAddress: false, hasDeleteStatement: false },
  ];
  const registry = [{ file: 'plugins/demo/scripts/known.mts' }];
  const { verdict, problems } = judgeDirectScripts(scanResult, registry, { reachableFiles: [] });
  assert.equal(verdict, 'FAIL');
  assert.deepEqual(problems, ['清单外新增直连脚本：plugins/demo/scripts/new.mts']);
});

test('脚本进入运行路径判定失败', () => {
  const scanResult = [{ file: 'plugins/demo/scripts/a.mts', extension: '.mts', hasProductionAddress: false, hasDeleteStatement: false }];
  const registry = [{ file: 'plugins/demo/scripts/a.mts' }];
  const { verdict, problems } = judgeDirectScripts(scanResult, registry, { reachableFiles: ['plugins/demo/scripts/a.mts'] });
  assert.equal(verdict, 'FAIL');
  assert.deepEqual(problems, ['直连脚本出现在运行路径：plugins/demo/scripts/a.mts']);
});

test('清单里的脚本消失判定失败', () => {
  const scanResult = [{ file: 'plugins/demo/scripts/a.mts', extension: '.mts', hasProductionAddress: false, hasDeleteStatement: false }];
  const registry = [{ file: 'plugins/demo/scripts/a.mts' }, { file: 'plugins/demo/scripts/gone.mts' }];
  const { verdict, problems } = judgeDirectScripts(scanResult, registry, { reachableFiles: [] });
  assert.equal(verdict, 'FAIL');
  assert.deepEqual(problems, ['清单里的脚本已不存在：plugins/demo/scripts/gone.mts']);
});

test('清单条目缺 file 或重复登记判定失败', () => {
  const scanResult = [{ file: 'plugins/demo/scripts/a.mts', extension: '.mts', hasProductionAddress: false, hasDeleteStatement: false }];
  const registry = [{}, { file: 'plugins/demo/scripts/a.mts' }, { file: 'plugins/demo/scripts/a.mts' }];
  const { verdict, problems } = judgeDirectScripts(scanResult, registry, { reachableFiles: [] });
  assert.equal(verdict, 'FAIL');
  assert.deepEqual(problems, ['清单里存在缺 file 的条目', '清单里重复登记：plugins/demo/scripts/a.mts']);
});
