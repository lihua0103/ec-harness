/** 会话右栏面板空态合同（源码级）：控制面对尚未发起运行的工作返回 *_NOT_FOUND，这是空态
 *  不是故障——三个面板必须把它降为 muted 空态文案，其余错误保持红字。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (relative: string): string =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

const i18nSource = read('../src/client/i18n.ts');
const panels: ReadonlyArray<[file: string, code: string, key: string]> = [
  ['formation-panel.tsx', 'FORMATION_NOT_FOUND', 'panel.formation.notFound'],
  ['plan-reassign-panel.tsx', 'ORCHESTRATION_PLAN_NOT_FOUND', 'panel.plan.notFound'],
  ['plan-activity-panel.tsx', 'ORCHESTRATION_PLAN_NOT_FOUND', 'panel.plan.notFound'],
];

for (const [file, code, key] of panels) {
  test(`${file}: ${code} degrades to the muted empty state, other errors stay red`, () => {
    const source = read(`../src/client/${file}`);
    assert.match(source, new RegExp(`reason.code === '${code}'`), 'the not-found code is matched explicitly');
    assert.match(source, /reason instanceof PlatformApiError/, 'the match goes through PlatformApiError, not message parsing');
    assert.match(source, /setMissing\(true\)/, 'the not-found path records a missing state instead of an error');
    assert.match(source, /setMissing\(false\)/, 'every reload clears the missing state');
    assert.match(source, new RegExp(`missing \\? t\\('${key}'`), 'the missing state renders the muted copy, not the error text');
    // 错误分支保持不变：仍然 role="alert" 红字。
    assert.match(source, /ec-wb-error-text" role="alert"/);
  });
}

test('the two not-found copy keys exist in the union and both locales', () => {
  for (const key of ['panel.formation.notFound', 'panel.plan.notFound']) {
    const declarations = i18nSource.split(`'${key}'`).length - 1;
    assert.ok(declarations >= 3, `${key} appears in the CopyKey union and both dictionaries`);
  }
  assert.match(i18nSource, /'panel\.formation\.notFound': '尚未生成队形：该工作还没有发起运行。'/);
  assert.match(i18nSource, /'panel\.plan\.notFound': '尚未生成计划：该工作还没有发起运行。'/);
});
