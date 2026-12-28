import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Host-profile capability contract (D10 freeze 2026-11-26, revised 2026-12-27). The employee/operations
// patch assets and the worker profile generator are configuration contracts, not suggestions. These
// tests read the assets as text — one added or removed `- id:` + `disabled: true` row anywhere fails,
// so a silent composition drift cannot land as "just config".
//
// 2026-12-27 ruling: this repository never hard-codes a disable over a Harness native capability
// (goal, schedule, tool-plugin-manager, hmr, ...). Upstream bundles own those defaults (web-app keeps
// the goal/schedule services on the host plane and lets each session preset own the agent tools;
// sdk-app enables tool-plugin-manager and disables hmr itself).
// Employee: only the default sidebar the enterprise nav replaces is disabled. Native chat rows
// (session, conversation, tools the workbench needs) and every native capability row must not appear.
// Operations: carries no disabled row and declares the retained set explicitly.
// Worker: setup-worker-profile.cjs writes no disabled row at all.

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

// Harness native capability rows no host of this repository may disable in code (see header).
const NATIVE_CAPABILITY_ROWS = [
  'tool-plugin-manager', 'schedule', 'tool-schedule', 'goal', 'command-goal', 'tool-goal', 'hmr',
  'plan-mode', 'tool-bash', 'tool-jobs', 'tool-fs', 'tool-skill', 'tool-ask-user',
];
const EMPLOYEE_DISABLED = ['ui-sidebar'];
const WORKER_DISABLED: string[] = [];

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

test('employee overlay never disables the native chat rows nor any Harness native capability row', () => {
  const ids = disabledIdRows(read(join(packageDir, 'employee-web.patch.yml')));
  for (const id of ['conversation', 'session', 'ui-conversation', 'ui-chat', 'ui-session', 'ui-layout']) {
    assert.ok(!ids.includes(id), `employee overlay must not disable native chat row: ${id}`);
  }
  for (const id of NATIVE_CAPABILITY_ROWS) {
    assert.ok(!ids.includes(id), `employee overlay must not disable Harness native capability row: ${id}`);
  }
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

test('setup-worker-profile.cjs disables no row: Harness native capabilities stay at upstream defaults', () => {
  const text = read(join(repoRoot, 'scripts', 'setup-worker-profile.cjs'));
  const ids = disabledIdRows(text);
  assert.deepEqual(ids, WORKER_DISABLED, `worker baseline must not disable any row, found: ${ids.join(', ')}`);
});