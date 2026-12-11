// 运行绑定检索的 states 缺省合同：不传 states 时只取 ACTIVE（与活库检索同口径），
// 显式传入（含只取候选）仍按调用方约束——生产消费路径不得在缺省时读到候选。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, digest } from '../lib/index.js';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const ctx = { pluginId: 'p', projectId: 'proj-a', orgId: 'org-a' };
const writeCtx = { pluginId: 'p', orgId: 'org-a' };
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };

const suiteFor = (knowledgeId, candidateDigest, claims) => ({
  id: 'pinned-states-suite',
  version: '1.0.0',
  knowledgeIds: [knowledgeId],
  cases: [
    { id: 'pos', group: 'positive', input: 1, expected: 1 },
    { id: 'neg', group: 'negative', input: 2, expected: 2 },
    { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
  ],
  execute: async (_record, testCase) => testCase.input,
  coverage: [{ knowledgeId, candidateDigest, claims }],
});

const activate = async (service, id, name) => {
  const record = service.capture(writeCtx, safeSeed(id, name));
  const dispose = service.registerValidator('p', suiteFor(id, record.contentDigest, [...record.claims]));
  try {
    const receipt = await service.validate(ctx, id, record.revision, 'pinned-states-suite', validator);
    assert.equal(receipt.state, 'ACTIVE');
  } finally {
    dispose();
  }
  return record;
};

const manualSnapshot = (context, records) => {
  const body = { context, records };
  return { ...body, snapshotDigest: digest(body) };
};

/** 快照内一条已激活、一条仍是候选；三个用例共用同一份固定集合。 */
const withPinnedStates = async (action) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-pinned-states-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  try {
    const active = await activate(service, 'pinned.states-active', 'generic');
    const candidate = service.capture(writeCtx, safeSeed('pinned.states-candidate'));
    const snapshot = manualSnapshot(
      ctx,
      [active, candidate].map((record) => ({
        knowledgeId: record.knowledgeId,
        revision: record.revision,
        contentDigest: record.contentDigest,
      })),
    );
    return await action(service, snapshot);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
};

test('without states the pinned search returns only ACTIVE records', () =>
  withPinnedStates((service, snapshot) => {
    const page = service.searchPinned(ctx, snapshot, { limit: 100 });
    assert.deepEqual(page.items.map((item) => item.knowledgeId), ['pinned.states-active']);
    assert.equal(page.items[0].state, 'ACTIVE');
    assert.equal(page.matched, 1);
  }));

test('explicit ACTIVE+CANDIDATE states return both records', () =>
  withPinnedStates((service, snapshot) => {
    const page = service.searchPinned(ctx, snapshot, { limit: 100, states: ['ACTIVE', 'CANDIDATE'] });
    assert.deepEqual(
      page.items.map((item) => item.knowledgeId).sort(),
      ['pinned.states-active', 'pinned.states-candidate'],
    );
    assert.equal(page.matched, 2);
  }));

test('explicit CANDIDATE-only states return only the candidate', () =>
  withPinnedStates((service, snapshot) => {
    const page = service.searchPinned(ctx, snapshot, { limit: 100, states: ['CANDIDATE'] });
    assert.deepEqual(page.items.map((item) => item.knowledgeId), ['pinned.states-candidate']);
    assert.equal(page.items[0].state, 'CANDIDATE');
  }));
