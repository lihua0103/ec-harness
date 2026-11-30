import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VizStore } from '../src/store.js';
import { deliveryContent } from '../src/deliver.js';
import { pageDigest, type ChartSpec } from '../src/spec.js';
import { sitesDataset, layout } from './fixtures.js';

function setup() {
  const store = new VizStore();
  store.putDataset(sitesDataset());
  store.putDataset({ ...sitesDataset(), id: 'unreferenced', name: 'SYNTHETIC_UNREFERENCED_CANARY', rows: [['SYNTHETIC_UNREFERENCED_CANARY', 9, 9, 'Q1', 'Synthetic']] });
  const specs: ChartSpec[] = [{ id: 'chart', title: 'Synthetic', mode: 'data', type: 'bar', datasetId: 'ds_sites', slots: { category: 'site', values: [{ column: 'pages' }] } }];
  const page = layout([{ kind: 'chart', i: 'one', specId: 'chart', x: 0, y: 0, w: 12, h: 6 }]);
  store.putSpecs(specs);
  store.putLayout(page);
  return { store, specs, page };
}

test('P02: store bundles and all delivery bytes exclude unreferenced datasets', () => {
  const { store } = setup();
  const bundle = store.bundle('page1');
  assert.deepEqual(bundle.datasets.map(d => d.id), ['ds_sites']);
  for (const file of deliveryContent(bundle).files) assert.equal(file.content.includes('SYNTHETIC_UNREFERENCED_CANARY'), false);
});

test('P02: direct delivery callers also get a minimal dependency closure', () => {
  const { store } = setup();
  const bundle = { ...store.bundle('page1'), datasets: store.allDatasets() };
  for (const file of deliveryContent(bundle).files) assert.equal(file.content.includes('SYNTHETIC_UNREFERENCED_CANARY'), false);
});

test('P02: shared dependencies are included exactly once', () => {
  const { store, specs, page } = setup();
  const second = { ...specs[0]!, id: 'chart-2', title: 'Synthetic second' };
  store.putPage([...specs, second], {
    ...page,
    items: [...page.items, { kind: 'chart', i: 'two', specId: 'chart-2', x: 12, y: 0, w: 12, h: 6 }],
  });
  const bundle = store.bundle('page1');
  assert.deepEqual(bundle.specs.map(spec => spec.id).sort(), ['chart', 'chart-2']);
  assert.deepEqual(bundle.datasets.map(dataset => dataset.id), ['ds_sites']);
  const content = deliveryContent(bundle);
  assert.equal(content.files.filter(file => file.name === 'snapshot.json').length, 1);
  assert.equal(content.files.find(file => file.name === 'snapshot.json')!.content.includes('SYNTHETIC_UNREFERENCED_CANARY'), false);
});

test('P02: a missing dependency fails before any delivery content is produced', () => {
  const { store, specs, page } = setup();
  const bundle = { ...store.bundle('page1'), datasets: store.allDatasets().filter(dataset => dataset.id !== 'ds_sites') };
  assert.throws(() => deliveryContent(bundle), /DATASET_NOT_FOUND/);
});

for (const scenario of ['unknown chart type', 'missing dataset', 'missing layout reference'] as const) {
  test(`P06: ${scenario} preserves all existing state`, () => {
    const { store, specs, page } = setup();
    const beforeBundle = structuredClone(store.bundle('page1'));
    const beforeState = structuredClone(store.describe());
    const beforeDatasets = structuredClone(store.allDatasets());
    const candidateSpecs = structuredClone(specs);
    const candidatePage = structuredClone(page);
    candidateSpecs[0]!.title = 'must not commit';

    if (scenario === 'unknown chart type') {
      // Deliberately malformed runtime input; exercise validation rather than TS types.
      Object.assign(candidateSpecs[0]!, { type: 'synthetic-unsupported-type' });
    } else if (scenario === 'missing dataset') {
      Object.assign(candidateSpecs[0]!, { datasetId: 'synthetic-missing-dataset' });
    } else {
      Object.assign(candidatePage.items[0]!, { specId: 'synthetic-missing-spec' });
    }

    assert.throws(() => store.putPage(candidateSpecs, candidatePage));
    assert.deepEqual(store.bundle('page1'), beforeBundle);
    assert.deepEqual(store.describe(), beforeState);
    assert.deepEqual(store.allDatasets(), beforeDatasets);
    assert.equal(pageDigest(store.bundle('page1')), pageDigest(beforeBundle));
  });
}

test('P06: rejected candidate build preserves existing page and digest', () => {
  const { store, specs, page } = setup();
  const before = structuredClone(store.bundle('page1'));
  const transactional = store;
  assert.equal(typeof transactional.putPage, 'function');
  assert.throws(() => transactional.putPage([{ ...specs[0]!, title: 'must not commit' }], { ...page, columns: 12 as 24 }));
  assert.deepEqual(store.bundle('page1'), before);
  assert.equal(pageDigest(store.bundle('page1')), pageDigest(before));
});
