import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkFacets } from '../src/api.js';
import { facetOptions, workListQuery } from '../src/view-models/work-facets.js';

// WB-10: the index facets are pure projections. A dimension the control plane never reported
// stays an empty menu, and the list query carries only the filters the employee actually chose.

const facets = (patch: Partial<WorkFacets> = {}): WorkFacets => ({
  states: [{ key: 'ACTIVE', count: 3 }],
  appIds: [{ key: 'listing', count: 2 }],
  projectIds: [{ key: 'p1', count: 3 }],
  workspaces: [{ key: 'ws-1', count: 2, label: '药学部' }],
  batches: [{ key: 'b-1', count: 1 }],
  ...patch,
});

test('WB-10 a missing or unreported facet dimension yields an empty option list', () => {
  assert.deepEqual(facetOptions(null, 'appIds'), []);
  assert.deepEqual(facetOptions(undefined, 'batches'), []);
  const partial = { states: [{ key: 'ACTIVE', count: 1 }] } as WorkFacets;
  assert.deepEqual(facetOptions(partial, 'appIds'), []);
  assert.deepEqual(facetOptions(partial, 'batches'), []);
});

test('WB-10 facet options keep the reported key and count verbatim', () => {
  const view = facets({ appIds: [{ key: 'listing', count: 2 }, { key: 'review', count: 0 }] });
  assert.deepEqual(facetOptions(view, 'appIds'), [{ key: 'listing', count: 2 }, { key: 'review', count: 0 }]);
  assert.deepEqual(facetOptions(view, 'batches'), [{ key: 'b-1', count: 1 }]);
});

test('WB-10 the list query carries only non-empty filters', () => {
  assert.equal(workListQuery({}).toString(), '');
  assert.equal(workListQuery({ projectId: '', appId: '  ', batch: '', query: ' ' }).toString(), '');
});

test('WB-10 the list query uses the work-list parameter names for every dimension', () => {
  const query = workListQuery({
    state: 'archived',
    projectId: 'p1',
    appId: 'listing',
    batch: 'b-1',
    query: 'contract',
    sort: 'recent',
    offset: 0,
    limit: 100,
  });
  assert.deepEqual([...query.keys()], ['state', 'projectId', 'appId', 'batch', 'query', 'sort', 'offset', 'limit']);
  assert.equal(query.get('state'), 'ARCHIVED');
  assert.equal(query.get('projectId'), 'p1');
  assert.equal(query.get('appId'), 'listing');
  assert.equal(query.get('batch'), 'b-1');
  assert.equal(query.get('query'), 'contract');
  assert.equal(query.get('offset'), '0');
  assert.equal(query.get('limit'), '100');
});

test('WB-10 the all-states view sends no state parameter', () => {
  const query = workListQuery({ state: 'all', appId: 'listing' });
  assert.equal(query.has('state'), false);
  assert.equal(query.get('appId'), 'listing');
});

test('WB-10 the list query carries the workspace only when one is chosen', () => {
  const query = workListQuery({ workspaceId: 'ws-1' });
  assert.deepEqual([...query.keys()], ['workspaceId']);
  assert.equal(query.get('workspaceId'), 'ws-1');
  assert.equal(workListQuery({ workspaceId: '' }).has('workspaceId'), false);
  assert.equal(workListQuery({ workspaceId: '  ' }).toString(), '');
});

test('WB-10 workspace facet options keep the reported buckets and their labels', () => {
  const view = facets({ workspaces: [{ key: 'ws-1', count: 2, label: '药学部' }, { key: 'ws-2', count: 0 }] });
  assert.deepEqual(facetOptions(view, 'workspaces'), [
    { key: 'ws-1', count: 2, label: '药学部' },
    { key: 'ws-2', count: 0 },
  ]);
  assert.deepEqual(facetOptions({ states: [{ key: 'ACTIVE', count: 1 }] } as WorkFacets, 'workspaces'), []);
});
