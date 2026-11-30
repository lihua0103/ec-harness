import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createArtifactSession, createArtifactExecution, writeArtifact } from '../src/artifacts.js';

test('session, execution and attempt isolation survives sequential and concurrent same-name writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'viz-artifacts-test-'));
  try {
    const a = createArtifactSession(root);
    const b = createArtifactSession(root);
    const a1 = createArtifactExecution(a);
    const a2 = createArtifactExecution(a);
    const b1 = createArtifactExecution(b);
    assert.notEqual(a.sessionId, b.sessionId);
    assert.equal(a1.sessionId, a2.sessionId);
    assert.notEqual(a1.executionId, a2.executionId);
    const first = await writeArtifact(a1, 'same.html', 'first');
    const paths = await Promise.all([a1, a2, b1].map((exec, i) => writeArtifact(exec, 'same.html', `next-${i}`)));
    assert.equal(new Set([first, ...paths]).size, 4);
    assert.equal(await readFile(first, 'utf8'), 'first');
    for (let i = 0; i < paths.length; i++) assert.equal(await readFile(paths[i]!, 'utf8'), `next-${i}`);
    assert.ok(first.includes(a.sessionId));
    assert.ok(first.includes(a1.executionId));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('rejects forged capabilities, traversal, Windows devices and alternate streams', async () => {
  const root = await mkdtemp(join(tmpdir(), 'viz-artifacts-test-'));
  try {
    const session = createArtifactSession(root);
    assert.throws(() => createArtifactExecution({ ...session }), /ARTIFACT_SESSION_INVALID/);
    const execution = createArtifactExecution(session);
    await assert.rejects(writeArtifact({ ...execution }, 'a.html', ''), /ARTIFACT_EXECUTION_INVALID/);
    for (const name of ['../page.html', 'a/b', 'a\\b', '/absolute', 'C:stream', 'CON.html', 'nul', 'LPT1.txt', 'trailing.', '.hidden', 'a:ads', '']) {
      await assert.rejects(writeArtifact(execution, name, ''), /ARTIFACT_NAME_INVALID/);
    }
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('pre-aborted artifact writes preserve reason and create nothing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'viz-artifacts-test-'));
  try {
    const reason = new Error('stop');
    const signal = AbortSignal.abort(reason);
    await assert.rejects(writeArtifact(createArtifactExecution(createArtifactSession(root)), 'a.html', '', { signal }), (err) => err === reason);
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});
