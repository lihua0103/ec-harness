/** 模型路由事实映射：四态证据（已声明、已配置、已探测、成功）各自独立成立或缺失，缺证据
 *  即 false，不猜测、不伪造可用性。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { modelRouteFactsOf } from '../src/api-data/model-route-facts.js';
import type { ModelCatalogEntry, ModelCatalogRecord, ModelConfigSnapshot } from '../src/models.js';
import type { ModelHealthRecord } from '../src/store.js';

const snapshot = (selectionId: string): ModelConfigSnapshot => ({
  selectionId,
  provider: 'p',
  model: 'm',
  adapter: 'a',
  catalogId: 'catalog-1',
  catalogDigest: 'digest-1',
  runtimeBundleDigest: 'bundle-1',
  verification: 'platform-verified',
  options: {},
  selectionSource: 'explicit',
  selectedAt: '2026-01-01T00:00:00.000Z',
});

const entry = (selectionId: string): ModelCatalogEntry => ({
  selectionId,
  provider: 'p',
  model: 'm',
  displayName: 'M',
  adapter: 'a',
  enabled: true,
  verification: 'platform-verified',
});

const catalog = (entries: ModelCatalogEntry[]): ModelCatalogRecord => ({
  catalogId: 'catalog-1',
  runtimeBundleDigest: 'bundle-1',
  entries,
  catalogDigest: 'digest-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

const health = (state: ModelHealthRecord['state']): ModelHealthRecord => ({
  selectionId: 'sel-1',
  state,
  checkedAt: '2026-01-01T00:00:00.000Z',
  revision: 1,
});

test('no model snapshot means every fact is false', () => {
  const facts = modelRouteFactsOf({ model: null, catalog: catalog([entry('sel-1')]), health: undefined });
  assert.equal(facts.declared, false);
  assert.equal(facts.configured, false);
  assert.equal(facts.probed, false);
  assert.equal(facts.succeeded, false);
});

test('a model without a matching catalog entry is declared but not configured', () => {
  const facts = modelRouteFactsOf({ model: snapshot('sel-1'), catalog: catalog([entry('other')]), health: undefined });
  assert.equal(facts.declared, true);
  assert.equal(facts.configured, false);
  assert.equal(facts.probed, false);
  assert.equal(facts.succeeded, false);
});

test('a matching catalog entry counts as configured', () => {
  const facts = modelRouteFactsOf({ model: snapshot('sel-1'), catalog: catalog([entry('sel-1')]), health: undefined });
  assert.equal(facts.configured, true);
});

test('a healthy probe is probed and succeeded', () => {
  const facts = modelRouteFactsOf({ model: null, catalog: undefined, health: health('healthy') });
  assert.equal(facts.probed, true);
  assert.equal(facts.succeeded, true);
});

test('a degraded probe is probed but not succeeded', () => {
  const facts = modelRouteFactsOf({ model: null, catalog: undefined, health: health('degraded') });
  assert.equal(facts.probed, true);
  assert.equal(facts.succeeded, false);
});
