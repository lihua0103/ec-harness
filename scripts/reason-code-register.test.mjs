// FAL-14 自测：只用合成字符串与临时目录构造正反例，不读真实源码。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { scanReasonCodes } from './lib/reason-codes/scan.mjs';
import { parseFailureCodeTable } from './lib/reason-codes/g0-table.mjs';
import { buildRegistry, compareRegistry } from './lib/reason-codes/registry.mjs';

/** 在临时目录里铺一套 packages/plugins 源码树，返回扫描根。 */
function scanFixture(t, files) {
  const root = mkdtempSync(path.join(tmpdir(), 'reason-codes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  return root;
}

test('两种登记写法被识别，其余位置的大写单词不算', (t) => {
  const root = scanFixture(t, {
    'packages/example/src/a.ts': [
      'export function f(input) {',
      "  if (!input) throw new PlatformError('LEDGER_SCOPE_DENIED', 'x');",
      "  return { ok: false, code: \"STALE_RECEIPT\", detail: 'd' };",
      '}',
      "const BARE_QUOTED = 'ALREADY_TERMINAL';",
      'const UNQUOTED_UPPER = FINALIZATION_CONFLICT;',
      "const HTTP_MAP = { 'BUDGET_EXHAUSTED': 429 };",
    ].join('\n'),
  });
  const found = scanReasonCodes(root, ['packages']);
  assert.deepEqual(found, [
    { code: 'LEDGER_SCOPE_DENIED', file: 'packages/example/src/a.ts', line: 2, form: 'error-arg' },
    { code: 'STALE_RECEIPT', file: 'packages/example/src/a.ts', line: 3, form: 'code-property' },
  ]);
});

test('Error 构造第一参数含裸 new Error，且无下划线或非 Error 构造不算', (t) => {
  const root = scanFixture(t, {
    'plugins/example/src/b.ts': [
      "throw new Error('KNOWLEDGE_SCOPE_ESCALATION');",
      "throw new ListingError('CANCELLED');",
      "throw new ParseAbort('UNBALANCED_PARENS', 'x');",
      "return new URL('NOT_A_CODE_HERE');",
      "const stamp = new Date('SOME_STAMP_VALUE');",
    ].join('\n'),
  });
  assert.deepEqual(scanReasonCodes(root, ['plugins']), [
    { code: 'KNOWLEDGE_SCOPE_ESCALATION', file: 'plugins/example/src/b.ts', line: 1, form: 'error-arg' },
  ]);
});

test('lib、node_modules、tests 目录与非登记扩展名整支跳过', (t) => {
  const root = scanFixture(t, {
    'packages/example/src/lib/hidden.ts': "throw new PlatformError('HIDDEN_LIB_CODE');",
    'packages/example/src/node_modules/vendor.ts': "code: 'VENDOR_CODE'",
    'packages/example/src/tests/helper.ts': "code: 'TESTS_CODE'",
    'packages/example/src/notes.txt': "throw new PlatformError('TXT_FILE_CODE');",
    'packages/example/src/ok.ts': "throw new PlatformError('VISIBLE_CODE');",
  });
  assert.deepEqual(scanReasonCodes(root, ['packages']), [
    { code: 'VISIBLE_CODE', file: 'packages/example/src/ok.ts', line: 1, form: 'error-arg' },
  ]);
});

test('无 src 的包目录与缺失的组目录不报错', (t) => {
  const root = scanFixture(t, {
    'packages/config-only/README.md': 'no src here',
    'packages/real/src/index.js': "export const fail = () => ({ code: 'CONFIG_ONLY_CODE' });",
  });
  assert.equal(scanReasonCodes(root, ['plugins', 'packages', 'apps']).length, 1);
});

test('Run 失败/未知事件的 reason 字面量纳入清单（含跨行与模板串分支）', (t) => {
  const root = scanFixture(t, {
    'packages/example/src/run.ts': [
      "runs.apply(runId, { type: 'fail', reason: 'WORKER_EXIT_UNPROVEN' }, rev, actor);",
      'runs.apply(',
      '  runId,',
      '  {',
      "    type: 'unknown',",
      "    reason: `${flag ? 'EXIT_SCOPE_INSUFFICIENT' : 'WORKER_CLEANUP_UNPROVEN'}:${detail}`,",
      '  },',
      '  rev,',
      '  actor,',
      ');',
      "const unrelated = { reason: 'NOT_A_FAILURE_REASON' };",
    ].join('\n'),
  });
  const found = scanReasonCodes(root, ['packages']);
  assert.deepEqual(found.map((item) => `${item.code}@${item.line}`), [
    'WORKER_EXIT_UNPROVEN@1',
    'EXIT_SCOPE_INSUFFICIENT@6',
    'WORKER_CLEANUP_UNPROVEN@6',
  ]);
  assert.ok(found.every((item) => item.form === 'run-failure-reason'));
});

test('parseFailureCodeTable 解析 §3 表并按位拆分并列码', () => {
  const markdown = [
    '## 1. 其他裁决',
    '',
    '| 不相关 | 表 |',
    '|---|---|',
    '',
    '## 3. 失败码统一登记（计划 §3 表 + 新增）',
    '',
    '| 失败码 | 语义 | HTTP |',
    '|---|---|---|',
    '| `RUN_BINDING_UNAVAILABLE` | Run 绑定缺失/损坏 | 404/400 |',
    '| `LEDGER_SCOPE_DENIED` / `LEDGER_REVISION_CONFLICT` | 项目账本越权 / 修订冲突 | 403 / 409 |',
    '| `TEMPLATE_FORBIDDEN` | 模板注册/固定无操作者角色 | 403 |',
    '',
    '## 4. 签署与生效',
  ].join('\n');
  assert.deepEqual(parseFailureCodeTable(markdown), [
    { code: 'RUN_BINDING_UNAVAILABLE', semantics: 'Run 绑定缺失/损坏', http: '404/400' },
    { code: 'LEDGER_SCOPE_DENIED', semantics: '项目账本越权', http: '403' },
    { code: 'LEDGER_REVISION_CONFLICT', semantics: '修订冲突', http: '409' },
    { code: 'TEMPLATE_FORBIDDEN', semantics: '模板注册/固定无操作者角色', http: '403' },
  ]);
});

test('parseFailureCodeTable 找不到 §3 表时返回空数组', () => {
  assert.deepEqual(parseFailureCodeTable('# 其他\n没有表格\n'), []);
});

test('buildRegistry 按码排序、标注 G0 对照并收集 g0OnlyCodes', () => {
  const scan = [
    { code: 'C_CODE', file: 'plugins/p/src/c.ts', line: 1, form: 'code-property' },
    { code: 'A_CODE', file: 'packages/a/src/a.ts', line: 9, form: 'error-arg' },
    { code: 'B_CODE', file: 'packages/a/src/b.ts', line: 3, form: 'code-property' },
    { code: 'A_CODE', file: 'packages/a/src/a.ts', line: 7, form: 'error-arg' },
  ];
  const g0 = [
    { code: 'A_CODE', semantics: '语义 A', http: '409' },
    { code: 'G0_ONLY_CODE', semantics: '只在表里', http: '503' },
  ];
  const registry = buildRegistry(scan, g0, { generatedAt: 'T', gitHead: 'head', scope: ['packages/*/src'] });
  assert.equal(registry.schema, 'dsh.reason-code-registry/1');
  assert.deepEqual(registry.scope, ['packages/*/src']);
  assert.deepEqual(registry.entries.map((entry) => entry.code), ['A_CODE', 'B_CODE', 'C_CODE']);
  const aCode = registry.entries[0];
  assert.equal(aCode.inG0Table, true);
  assert.equal(aCode.semantics, '语义 A');
  assert.equal(aCode.http, '409');
  assert.deepEqual(aCode.sources, [
    { file: 'packages/a/src/a.ts', line: 7, form: 'error-arg' },
    { file: 'packages/a/src/a.ts', line: 9, form: 'error-arg' },
  ]);
  assert.equal(registry.entries[1].inG0Table, false);
  assert.equal(registry.entries[1].semantics, null);
  assert.deepEqual(registry.g0OnlyCodes, ['G0_ONLY_CODE']);
});

test('compareRegistry 区分清单外新增与过期条目，一致时双空', () => {
  const before = [
    { code: 'KEPT_CODE', file: 'packages/a/src/a.ts', line: 1, form: 'error-arg' },
    { code: 'REMOVED_CODE', file: 'packages/a/src/b.ts', line: 2, form: 'code-property' },
  ];
  const registry = buildRegistry(before, [], { generatedAt: 'T', gitHead: 'head', scope: [] });
  assert.deepEqual(compareRegistry(registry, before), { unexpected: [], stale: [] });

  const after = [
    { code: 'KEPT_CODE', file: 'packages/a/src/a.ts', line: 1, form: 'error-arg' },
    { code: 'ADDED_CODE', file: 'packages/a/src/c.ts', line: 5, form: 'error-arg' },
  ];
  const comparison = compareRegistry(registry, after);
  assert.deepEqual(comparison.unexpected.map((item) => item.code), ['ADDED_CODE']);
  assert.deepEqual(comparison.unexpected[0].sources, [{ file: 'packages/a/src/c.ts', line: 5, form: 'error-arg' }]);
  assert.deepEqual(comparison.stale.map((item) => item.code), ['REMOVED_CODE']);
});
