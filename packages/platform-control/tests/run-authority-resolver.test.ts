import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { digest } from '@ec-clinical/platform-knowledge/schema';
import { controlRunResolver } from '../src/cordis.js';
import { PlatformError } from '../src/registry.js';
import type { RunRecord } from '../src/store.js';

const runId = 'run-test';
const context = { orgId: 'org-test', region: 'test', pluginId: 'dm-dvp', projectId: 'p' };
const records = [{ knowledgeId: 'demo', revision: 1, contentDigest: digest('synthetic') }];
const snapshotDigest = digest({ context, records });
const identity = { bindId: 'bind-test', bindDigest: digest('binding'), bindingEpoch: 2 };
const registeredAt = '2026-01-01T00:00:00Z';
const knowledge = {
  ...context, ...identity, snapshotDigest, total: 1, records, boundAt: registeredAt,
  bindingMode: 'service', validUntil: '2099-01-01T00:00:00Z',
};

test('Host resolver invalidates a superseded binding immediately and cannot recover from denied, missing or mismatched records via file', t => {
  const dir = mkdtempSync(join(tmpdir(), 'run-authorization-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'job.json');
  const original = process.env.NODE_ENV;
  t.after(() => { if (original === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = original; });
  const projected = { context, records, runId, snapshotDigest };
  writeFileSync(path, JSON.stringify(projected));
  let active = true;
  let mode = 'registered';
  const service = {
    getRun() {
      if (mode === 'not-found') throw new PlatformError('RUN_NOT_FOUND');
      if (mode === 'denied') throw new PlatformError('PLATFORM_AUTHORIZATION_DENIED');
      return { runId, ...(mode === 'missing' ? {} : { knowledge }) } as RunRecord;
    },
    resolveRunKnowledgeBinding() {
      return {
        runId, ...context, bindId: identity.bindId, digest: identity.bindDigest, registeredAt,
        status: active ? 'active' as const : 'superseded' as const,
      };
    },
  };
  process.env.NODE_ENV = 'production';
  const resolve = controlRunResolver(service, path);
  assert.equal(resolve(runId)?.context.projectId, context.projectId);
  assert.equal(resolve('different'), undefined);
  active = false;
  assert.equal(resolve(runId), undefined);
  process.env.NODE_ENV = 'development';
  const legacy = controlRunResolver(service, path);
  for (mode of ['denied', 'missing']) {
    assert.equal(resolve(runId), undefined);
    assert.equal(legacy(runId), undefined);
  }
  mode = 'not-found';
  assert.equal(resolve(runId), undefined);
  assert.ok(legacy(runId));
  writeFileSync(path, JSON.stringify({ ...projected, expiresAt: '2000-01-01T00:00:00Z' }));
  assert.equal(legacy(runId), undefined);
  writeFileSync(path, JSON.stringify({ ...projected, ...identity, bindingMode: 'service', expiresAt: knowledge.validUntil }));
  assert.equal(legacy(runId), undefined);
});
