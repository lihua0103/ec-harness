// Platform knowledge integration for dm-listing. The platform now accepts only SafeSeed
// abstractions approved by an independently installed checker; legacy KnowledgeDraft writes are
// rejected and pre-boundary rows are exercised through the store (event paging only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { KnowledgeStore } from '@ec-clinical/platform-knowledge/store';
import { createApprovedAbstractionChecker, type SafeAbstraction, type SafeSeed } from '@ec-clinical/platform-knowledge/safety';
import type { ValidationSuite } from '@ec-clinical/platform-knowledge/schema';
import { listingSeeds, listingKnowledgeContribution, LISTING_PLUGIN_ID, LISTING_SEED_VERSION } from '../src/knowledge-seeds.ts';
import { METHOD_TOPICS, type MethodTopic } from '../src/scenario-methods.ts';

const context = { pluginId: 'dm-listing' };
const validator = { actorId: 'exec-1', kind: 'validator' as const };
const abstraction: SafeAbstraction = {
  applicability: ['需求明确要求重复标记'],
  method: '按明确键标记每个重复成员，不筛除其他行',
  validationStrategy: 'duplicate marker keeps all rows',
  limitations: ['不适用于只输出重复行的筛选需求'],
  syntheticCases: [{ input: 'A,A,B', expected: 'true,true,false' }],
  version: '1.0.0',
};
const revisedAbstraction: SafeAbstraction = { ...abstraction, method: '修订后的合成方法正文' };
const localSeed: SafeSeed = { knowledgeId: 'duplicate-marker', topics: ['row-logic'], cardMeta: null, abstraction };
const revisedSeed: SafeSeed = { knowledgeId: 'duplicate-marker', topics: ['row-logic'], cardMeta: null, abstraction: revisedAbstraction };
const unapproved: SafeSeed = {
  knowledgeId: 'unapproved-seed',
  topics: [],
  cardMeta: null,
  abstraction: { ...abstraction, method: '未批准合成正文' },
};
const checker = createApprovedAbstractionChecker([
  ...listingSeeds.map(seed => ({ abstraction: seed.abstraction, topics: seed.topics })),
  localSeed, revisedSeed,
].map(seed => ({ abstraction: seed.abstraction, topics: seed.topics })));

const serviceAt = (root: string) => new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: checker });

function suiteFor(
  target: { knowledgeId: string; contentDigest: string; claims?: readonly string[] },
  execute?: ValidationSuite['execute'],
): ValidationSuite {
  // Live capture always derives the abstraction claim; historical rows may omit it, in which
  // case the suite would not cover a claim and should fail loudly here instead of silently.
  assert.ok(target.claims?.length, 'captured record must expose at least one claim');
  return {
    id: 'duplicate-check',
    version: '1',
    knowledgeIds: [target.knowledgeId],
    coverage: [{ knowledgeId: target.knowledgeId, candidateDigest: target.contentDigest, claims: [...target.claims] }],
    cases: [
      { id: 'pair-and-single', group: 'positive', input: ['A', 'A', 'B'], expected: [true, true, false] },
      { id: 'no-duplicates', group: 'negative', input: ['A', 'B'], expected: [false, false] },
      { id: 'empty', group: 'boundary', input: [], expected: [] },
    ],
    execute: execute ?? (async (_runtime, testCase) => {
      const rows = testCase.input as string[];
      return rows.map(value => rows.filter(candidate => candidate === value).length > 1);
    }),
  };
}

test('safe candidate activates through real cases and stays isolated to its plugin', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-knowledge-'));
  const service = serviceAt(root);
  try {
    service.registerContribution({ pluginId: 'dm-listing', scenarioAliases: { manual: ['review'] } });
    const record = service.capture(context, localSeed);
    assert.equal(record.state, 'CANDIDATE');
    assert.deepEqual(record.topics, ['row-logic']);
    assert.equal(service.search(context).total, 0, 'CANDIDATE is not returned by the default ACTIVE search');
    service.registerValidator(LISTING_PLUGIN_ID, suiteFor(record));
    const receipt = await service.validate(context, 'duplicate-marker', 1, 'duplicate-check', validator);
    assert.equal(receipt.passed, true);
    assert.equal(receipt.state, 'ACTIVE');
    assert.equal(service.search(context, { query: '重复 标记' }).total, 1);
    assert.equal(service.search({ pluginId: 'other-plugin' }, { states: ['CANDIDATE'] }).total, 0);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('seed import is atomic and idempotent; one unapproved seed rejects the batch before persistence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-seeds-'));
  const service = serviceAt(root);
  try {
    const imported = service.importSeeds(LISTING_PLUGIN_ID, LISTING_SEED_VERSION, listingSeeds);
    assert.equal(imported.imported, listingSeeds.length);
    assert.equal(imported.conflicts.length, 0);
    assert.equal(service.importSeeds(LISTING_PLUGIN_ID, LISTING_SEED_VERSION, listingSeeds).imported, 0);
    assert.equal(service.search(context, { states: ['CANDIDATE'], limit: 100 }).total, listingSeeds.length);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
  const mixedRoot = await mkdtemp(join(tmpdir(), 'knowledge-seeds-mixed-'));
  const mixed = serviceAt(mixedRoot);
  try {
    assert.throws(
      () => mixed.importSeeds(LISTING_PLUGIN_ID, '2026.11.27.9', [listingSeeds[0]!, unapproved]),
      /KNOWLEDGE_SAFETY_REJECTED/,
    );
    assert.equal(mixed.search(context, { states: ['CANDIDATE'], limit: 100 }).total, 0, 'no partial seed batch');
  } finally {
    mixed.close();
    await rm(mixedRoot, { recursive: true, force: true });
  }
});

test('failed cases cannot activate; a validator bound to another target is refused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-validation-'));
  const service = serviceAt(root);
  try {
    const record = service.capture(context, localSeed);
    const unregister = service.registerValidator(LISTING_PLUGIN_ID, suiteFor(record, async () => true));
    const receipt = await service.validate(context, 'duplicate-marker', record.revision, 'duplicate-check', validator);
    assert.equal(receipt.passed, false);
    assert.equal(receipt.state, 'CANDIDATE');
    unregister();
    service.registerValidator(LISTING_PLUGIN_ID, {
      ...suiteFor(record, async () => []),
      knowledgeIds: ['another-target'],
      coverage: [],
    });
    await assert.rejects(service.validate(context, 'duplicate-marker', record.revision, 'duplicate-check', validator), /TARGET_MISMATCH/);
    assert.equal(service.search(context).total, 0);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('snapshots persist across restart and revocation never rewrites history', async () => {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-snapshot-'));
  const path = join(root, 'knowledge.sqlite');
  let service = serviceAt(root);
  try {
    const record = service.capture(context, localSeed);
    service.registerValidator(LISTING_PLUGIN_ID, suiteFor(record));
    await service.validate(context, 'duplicate-marker', record.revision, 'duplicate-check', validator);
    const snapshot = service.snapshot(context, 'run-1');
    service.capture(context, revisedSeed, record.revision);
    assert.equal(service.search(context).items[0]?.revision, 1);
    assert.deepEqual(service.snapshot(context, 'run-1'), snapshot);
    service.close();
    service = serviceAt(root);
    assert.deepEqual(service.readSnapshot(context, 'run-1'), snapshot);
    service.setState(context, 'duplicate-marker', 2, 'REVOKED', 'synthetic revocation');
    assert.equal(service.search(context).total, 0);
    assert.deepEqual(service.readSnapshot(context, 'run-1'), snapshot);
    assert.throws(() => service.snapshot(context, 'run-1'), /SNAPSHOT_IMMUTABLE/);
    assert.throws(() => service.readSnapshot({ ...context, projectId: 'other' }, 'run-1'), /SNAPSHOT_NOT_FOUND/);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('every dm_listing_scenario_methods topic resolves a shipped SafeSeed through catalogue topics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scenario-topics-'));
  const service = serviceAt(root);
  try {
    service.registerContribution(listingKnowledgeContribution);
    service.importSeeds(LISTING_PLUGIN_ID, LISTING_SEED_VERSION, listingSeeds);
    const scenarioName: Record<MethodTopic, string | undefined> = {
      intake: undefined, manual: 'manual', medical: 'medical', pk: 'pk', 'pk-be': 'be', 'pk-sad-mad': 'sad-mad',
    };
    for (const topic of METHOD_TOPICS) {
      const topics = topic === 'intake' ? ['intake'] : topic === 'pk-be' ? ['pk', 'pk-be'] : topic === 'pk-sad-mad' ? ['pk', 'pk-sad-mad'] : topic === 'pk' ? ['pk'] : [topic];
      const result = service.search({ pluginId: LISTING_PLUGIN_ID, scenario: scenarioName[topic] }, {
        states: ['ACTIVE', 'CANDIDATE'], topics, limit: 100,
      });
      assert(result.items.length >= 1, `topic ${topic} returned no methods`);
    }
    const medical = service.search({ pluginId: LISTING_PLUGIN_ID, scenario: 'medical' }, {
      states: ['ACTIVE', 'CANDIDATE'], topics: ['medical'], limit: 100,
    });
    assert(medical.items.some(item => item.knowledgeId === 'dm-listing.review.methods'));
    assert.equal(join(root, 'knowledge.sqlite').length > 0, true);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('event totals stay exact past 1000 and paging beyond the old cap is complete', async () => {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-events-count-'));
  const path = join(root, 'knowledge.sqlite');
  const seedService = serviceAt(root);
  try {
    seedService.capture(context, localSeed);
  } finally {
    seedService.close();
  }
  const store = new KnowledgeStore(path);
  try {
    for (let revision = 1; revision <= 1004; revision++) {
      store.event('duplicate-marker', revision, 'SYNTHETIC_EVENT', { revision });
    }
  } finally {
    store.close();
  }
  const service = serviceAt(root);
  try {
    const feed = service.events(context, 'duplicate-marker', 0, 50);
    assert.equal(feed.total, 1005, 'total must be the SQL COUNT, not a fetched-length cap');
    const tail = service.events(context, 'duplicate-marker', 1000, 10);
    assert.equal(tail.items.length, 5, 'paging beyond the old 1000 cap must return the remaining events');
    let seen = 0;
    for (let offset = 0; ;) {
      const page = service.events(context, 'duplicate-marker', offset, 100);
      seen += page.items.length;
      offset += page.items.length;
      if (offset >= page.total) break;
    }
    assert.equal(seen, 1005, 'page concatenation must cover the whole feed without duplicates or gaps');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
