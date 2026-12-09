import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir, unlink, link, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { sealDelivery, verifyDelivery } from '../src/deliver.js';
import { createArtifactSession, createArtifactExecution } from '../src/artifacts.js';
import { bundleOf, layout, spec } from './fixtures.js';

function page(pageId = 'same-page') {
  return bundleOf([spec({ id: 'd1', title: 'Count', type: 'bar', datasetId: 'ds_sites', slots: { category: 'site', values: [{ column: 'pages' }] } })],
    layout([{ kind: 'chart', i: 'c1', specId: 'd1', x: 0, y: 0, w: 12, h: 6 }], pageId));
}
async function withRoot(fn: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'viz-seal-test-'));
  try { await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
}
async function published(root: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name);
    if (entry.name === 'published') found.push(path);
    else found.push(...await published(path));
  }
  return found;
}

test('actual primary page is the returned, hashed file; manifest excludes only itself', () => withRoot(async root => {
  const sealed = await sealDelivery(root, page(), [], undefined, { primaryPage: { name: 'participants.html', content: '<html>actual content</html>' } });
  assert.equal(await readFile(sealed.pagePath, 'utf8'), '<html>actual content</html>');
  assert.equal(sealed.manifest.primaryPage, 'participants.html');
  assert.deepEqual((await readdir(sealed.directory)).sort(), ['acceptance.json', 'manifest.json', 'participants.html', 'snapshot.json']);
  assert.deepEqual(await verifyDelivery(sealed.directory), sealed.manifest);
  await writeFile(sealed.pagePath, 'tampered');
  await assert.rejects(verifyDelivery(sealed.directory), /DELIVERY_DIGEST_MISMATCH/);
}));

test('same page and execution, concurrent sessions all preserve history', () => withRoot(async root => {
  const a = createArtifactExecution(createArtifactSession(root));
  const b = createArtifactExecution(createArtifactSession(root));
  const pair = { specId: 'd1', designRef: 'design', renderRef: 'render', knownDiffs: [] };
  const first = await sealDelivery(root, page(), [{ ...pair, verdict: 'match' }], undefined, { execution: a });
  const firstManifest = await readFile(first.manifestPath, 'utf8');
  const rest = await Promise.all([a, a, b].map(execution => sealDelivery(root, page(), [{ ...pair, verdict: 'match' }], undefined, { execution })));
  assert.equal(new Set([first, ...rest].map(x => x.directory)).size, 4);
  assert.equal(await readFile(first.manifestPath, 'utf8'), firstManifest);
  assert.equal(first.manifest.files.find(f => f.name === 'acceptance.json')!.sha256, rest[0]!.manifest.files.find(f => f.name === 'acceptance.json')!.sha256);
  for (const delivery of [first, ...rest]) assert.deepEqual(await verifyDelivery(delivery.directory), delivery.manifest);
}));

test('pending pairs are refused at seal time (DELIVERY_ACCEPTANCE_REQUIRED)', () => withRoot(async root => {
  const pair = { specId: 'd1', designRef: 'design', renderRef: 'render', knownDiffs: [] };
  const before = readdirSync(root).sort().join('\n');
  await assert.rejects(sealDelivery(root, page(), [{ ...pair, verdict: 'pending' }]), (error) => error instanceof Error && error.message === 'DELIVERY_ACCEPTANCE_REQUIRED');
  const after = readdirSync(root).sort().join('\n');
  assert.equal(after, before);
}));

test('page IDs never enter filesystem paths; primary names and root mismatch are rejected', () => withRoot(async root => {
  const sealed = await sealDelivery(root, page('../../untrusted-page'));
  assert.ok(!sealed.directory.includes('untrusted-page'));
  for (const name of ['../page.html', 'CON.html', 'x.html:ads', 'snapshot.json']) {
    await assert.rejects(sealDelivery(root, page(), [], undefined, { primaryPage: { name, content: '' } }));
  }
  const execution = createArtifactExecution(createArtifactSession(join(root, 'other')));
  await assert.rejects(sealDelivery(root, page(), [], undefined, { execution }), /DELIVERY_ROOT_MISMATCH/);
}));

for (const filename of ['snapshot.json', 'page.html', 'acceptance.json', 'manifest.json']) {
  for (const phase of ['before-write', 'after-write'] as const) {
    test(`injected failure ${phase} ${filename} never publishes or changes history`, () => withRoot(async root => {
      const prior = await sealDelivery(root, page());
      const original = await readFile(prior.manifestPath, 'utf8');
      const failure = Object.assign(new Error('injected write failure'), { code: 'EIO' });
      let staging = '';
      await assert.rejects(sealDelivery(root, page(), [], undefined, { faultInjector(event) {
        staging = event.staging;
        if (event.phase === phase && event.name === filename) throw failure;
      } }), err => err === failure);
      assert.deepEqual(await published(root), [prior.directory]);
      assert.equal(await readFile(prior.manifestPath, 'utf8'), original);
      await assert.rejects(verifyDelivery(staging), /DELIVERY_NOT_PUBLISHED/);
      await verifyDelivery(prior.directory);
    }));
  }
}

for (const phase of ['before-verify', 'before-publish'] as const) {
  test(`injected ${phase} error does not publish`, () => withRoot(async root => {
    const failure = new Error(phase);
    await assert.rejects(sealDelivery(root, page(), [], undefined, { faultInjector(e) { if (e.phase === phase) throw failure; } }), err => err === failure);
    assert.deepEqual(await published(root), []);
  }));
}

for (const phase of ['before-write', 'after-write', 'before-verify', 'before-publish'] as const) {
  test(`cancellation at ${phase} retains only private staging`, () => withRoot(async root => {
    const controller = new AbortController();
    const reason = new Error('cancelled');
    await assert.rejects(sealDelivery(root, page(), [], undefined, { signal: controller.signal, faultInjector(e) { if (e.phase === phase) controller.abort(reason); } }), err => err === reason);
    assert.deepEqual(await published(root), []);
  }));
}

test('pre-aborted sealing creates nothing, aborted verification fails, post-commit cancellation keeps history', () => withRoot(async root => {
  const controller = new AbortController();
  const reason = new Error('cancelled');
  controller.abort(reason);
  await assert.rejects(sealDelivery(root, page(), [], undefined, { signal: controller.signal }), err => err === reason);
  assert.deepEqual(await readdir(root), []);
  const commitController = new AbortController();
  const sealed = await sealDelivery(root, page(), [], undefined, { signal: commitController.signal });
  commitController.abort(reason);
  await assert.rejects(verifyDelivery(sealed.directory, { signal: controller.signal }), err => err === reason);
  await verifyDelivery(sealed.directory);
}));

test('staged corruption is caught before publication', () => withRoot(async root => {
  await assert.rejects(sealDelivery(root, page(), [], undefined, { async faultInjector(e) {
    if (e.phase === 'before-verify') await writeFile(join(e.staging, 'page.html'), 'broken');
  } }), /DELIVERY_DIGEST_MISMATCH/);
  assert.deepEqual(await published(root), []);
}));

for (const filename of ['snapshot.json', 'page.html', 'acceptance.json', 'manifest.json']) {
  test(`exclusive filesystem write rejects existing ${filename}`, () => withRoot(async root => {
    await assert.rejects(sealDelivery(root, page(), [], undefined, { async faultInjector(e) {
      if (e.phase === 'before-write' && e.name === filename) await writeFile(join(e.staging, filename), 'existing sentinel');
    } }), (err: NodeJS.ErrnoException) => err.code === 'EEXIST');
    assert.deepEqual(await published(root), []);
  }));
}

test('actual commit rename failure retains unpublished complete staging', () => withRoot(async root => {
  let moved = '';
  await assert.rejects(sealDelivery(root, page(), [], undefined, { async faultInjector(e) {
    if (e.phase === 'before-publish') {
      moved = `${e.staging}-retained`;
      await rename(e.staging, moved);
    }
  } }), (err: NodeJS.ErrnoException) => err.code === 'ENOENT');
  assert.deepEqual(await published(root), []);
  assert.equal((await readdir(moved)).length, 4);
  await assert.rejects(verifyDelivery(moved), /DELIVERY_NOT_PUBLISHED/);
}));

test('initial directory I/O failure propagates without publishing', () => withRoot(async root => {
  await writeFile(join(root, 'sessions'), 'not a directory');
  await assert.rejects(sealDelivery(root, page()));
  assert.deepEqual(await published(root), []);
}));

for (const mutation of ['missing', 'extra', 'manifest-path', 'duplicate', 'metadata', 'directory', 'hardlink'] as const) {
  test(`verification rejects ${mutation}`, () => withRoot(async root => {
    const sealed = await sealDelivery(root, page());
    if (mutation === 'missing') await unlink(sealed.pagePath);
    if (mutation === 'extra') await writeFile(join(sealed.directory, 'extra.html'), '');
    if (mutation === 'directory') { await unlink(sealed.pagePath); await mkdir(sealed.pagePath); }
    if (mutation === 'hardlink') await link(sealed.pagePath, join(dirname(sealed.directory), 'linked.html'));
    if (['manifest-path', 'duplicate', 'metadata'].includes(mutation)) {
      const manifest = structuredClone(sealed.manifest);
      if (mutation === 'manifest-path') manifest.files[0]!.name = '../outside';
      if (mutation === 'duplicate') manifest.files[1] = manifest.files[0]!;
      if (mutation === 'metadata') manifest.pageId = 'different';
      await writeFile(sealed.manifestPath, JSON.stringify(manifest));
    }
    await assert.rejects(verifyDelivery(sealed.directory));
  }));
}
