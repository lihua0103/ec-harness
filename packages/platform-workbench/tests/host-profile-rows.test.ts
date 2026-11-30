import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// D10 host-profile freeze (2026-11-26). The employee/operations patch assets and the worker
// profile generator are configuration contracts, not suggestions: the effective row sets were
// fixed against the D04 seam matrix (docs/DEV-D04-NATIVE-SEAM-MATRIX.md §2.4, ADR-0003 2026-11-25
// revision). These tests read the assets as text — one added or removed `- id:` + `disabled: true`
// row anywhere fails, so a silent composition drift cannot land as "just config".
//
// Employee: the management/persistence/HMR surface is disabled (7 governance rows + the default
// sidebar the enterprise nav replaces). Native chat rows (session, conversation, tools the
// workbench needs) must not appear here.
// Operations: the management host keeps the same eight rows mounted (ADR-0003: "运维 profile 不受
// 影响"); its asset therefore carries no disabled row and declares the retained set explicitly.
// Worker: setup-worker-profile.cjs is the D14 owner's baseline and this ticket only references it.

const here = dirname(fileURLToPath(import.meta.url));
const packageDir = join(here, '..');
const repoRoot = join(packageDir, '..', '..');

const read = (path: string): string => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

// Patch rows are `- id: x` followed by an indented `disabled: true`; the worker generator writes
// the same two lines as quoted string literals inside its GOVERNANCE_PATCH array.
const ID_LINE = /^\s*'?- id:\s*(\S+?)'?,?\s*$/;
const DISABLED_LINE = /^\s*'?\s*disabled:\s*true\s*'?,?\s*$/;
const COMMENT_OR_BLANK = /^\s*(#|$)/;

/** Disabled row ids in file order (duplicates preserved so drift in either direction is visible). */
function disabledIdRows(text: string): string[] {
  const rows = text.split('\n');
  const ids: string[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const id = ID_LINE.exec(rows[index]);
    if (id && DISABLED_LINE.test(rows[index + 1] ?? '')) ids.push(id[1]);
  }
  return ids;
}

/** Every non-comment line, for asserting the freeze file carries rows and nothing else. */
function contentLines(text: string): string[] {
  return text.split('\n').filter((line) => !COMMENT_OR_BLANK.test(line));
}

const EMPLOYEE_DISABLED = [
  'ui-sidebar',
  'tool-plugin-manager',
  'schedule',
  'tool-schedule',
  'goal',
  'command-goal',
  'tool-goal',
  'hmr',
];
const WORKER_DISABLED = [
  'tool-plugin-manager',
  'schedule',
  'tool-schedule',
  'goal',
  'command-goal',
  'tool-goal',
  'hmr',
];

const sorted = (values: string[]): string[] => [...values].sort();

test('employee-web.patch.yml disables exactly the frozen employee row set', () => {
  const text = read(join(packageDir, 'employee-web.patch.yml'));
  const ids = disabledIdRows(text);
  assert.equal(new Set(ids).size, ids.length, `duplicate disabled row: ${ids.join(', ')}`);
  assert.deepEqual(sorted(ids), sorted(EMPLOYEE_DISABLED), `employee disabled rows drifted: ${ids.join(', ')}`);

  // The file is a freeze asset: rows and their disabled flag, no extra config rows.
  for (const line of contentLines(text)) {
    assert.match(line, /^(\s*- id: \S+|\s*disabled: true)$/, `unexpected row content in employee overlay: ${line}`);
  }
});

test('employee overlay never disables the native chat rows and never carries the worker-only set', () => {
  const ids = disabledIdRows(read(join(packageDir, 'employee-web.patch.yml')));
  for (const id of ['conversation', 'session', 'ui-conversation', 'ui-chat', 'ui-session', 'ui-layout']) {
    assert.ok(!ids.includes(id), `employee overlay must not disable native chat row: ${id}`);
  }
  // The employee host also replaces the default sidebar; the worker never had one to disable.
  assert.deepEqual(sorted(ids.filter((id) => id !== 'ui-sidebar')), sorted(WORKER_DISABLED));
});

test('operations-web.patch.yml freezes the management host to zero disabled rows', () => {
  const text = read(join(packageDir, 'operations-web.patch.yml'));
  assert.deepEqual(disabledIdRows(text), [], 'operations overlay must not disable any row');

  // The retained set is declared in the file so a reader or checker sees what stays mounted.
  const retained = /^#\s*retained-rows:\s*(.+)$/m.exec(text);
  assert.ok(retained, 'operations overlay must declare its retained-rows line');
  assert.deepEqual(
    retained[1].trim().split(/\s+/),
    EMPLOYEE_DISABLED,
    'operations retained rows must stay the complement of the employee freeze',
  );
});

test('setup-worker-profile.cjs keeps its frozen worker governance rows', () => {
  const text = read(join(repoRoot, 'scripts', 'setup-worker-profile.cjs'));
  const ids = disabledIdRows(text);
  assert.equal(new Set(ids).size, ids.length, `duplicate disabled row in worker baseline: ${ids.join(', ')}`);
  assert.deepEqual(sorted(ids), sorted(WORKER_DISABLED), `worker baseline drifted: ${ids.join(', ')}`);
});