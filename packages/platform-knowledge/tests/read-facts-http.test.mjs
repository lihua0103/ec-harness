// 控制面只读供数 HTTP 回归：/citations、/coverage-facts、/project-profile 三条只读路由各一正一反
// （体不合法 400，档案缺失 404 掩蔽），以及 HttpKnowledgeAccess 三个只读方法的往返。
// 全部用临时目录合成库与本地 HTTP 服务；三条路由不挂服务间凭据，覆盖矩阵按转发头租户收窄。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { once } from 'node:events';
import { KnowledgeService, HttpKnowledgeAccess, createKnowledgeServiceServer, headerIdentityAuthenticator, digest } from '../lib/index.js';
import { KnowledgeStore } from '../lib/store.js';
import { canonical } from '../lib/schema.js';

import { safeChecker, safeSeed, SAFE_TOPICS, SAFE_ABSTRACTIONS } from './fixtures/safe-catalogue.mjs';

const writeCtx = { pluginId: 'p', orgId: 'acme', region: 'eu' };
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };
const CARD_ID = 'k-http-card';
const PLAIN_ID = 'k-http-plain';
const RUN_ID = 'run-http-1';

const cardSeed = (knowledgeId, name = 'generic') => ({
  knowledgeId,
  topics: [...SAFE_TOPICS[name]],
  cardMeta: {
    scenarioFamily: 'rule-design',
    appliesTo: { pageSet: ['EC', 'FEC'], edcFamilies: ['edc-a', 'edc-b'] },
    evidenceSlots: [{ slot: 'slot-a', sourcePriority: ['manual-review'], requiredWhen: 'always' }],
    triage: [{ page: 'EC', rule: 'route-a' }],
    conflictsWith: [],
  },
  abstraction: structuredClone(SAFE_ABSTRACTIONS[name]),
});

const suiteFor = (knowledgeId, candidateDigest, claims) => ({
  id: 'read-facts-suite',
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

/** 项目档案的合成文档：与原 registerProfileExtraction 输入同一封闭形状（登记口径见 pg-store-parity 夹具）。 */
const profileDocument = {
  edcFamily: { value: 'Rave', confidence: 'high', evidence: [{ kind: 'protocol', locator: 'protocol.pdf#p.3', digest: 'a'.repeat(64) }] },
  edcVersion: { value: 'v2.1', confidence: 'high', evidence: [{ kind: 'als', locator: 'als.xlsx#B2', digest: 'b'.repeat(64) }] },
  studyType: { value: 'interventional', confidence: 'high', evidence: [] },
  phase: { value: 'III', confidence: 'high', evidence: [] },
  design: { value: 'parallel', confidence: 'high', evidence: [] },
  visitStructureSummary: { value: 'baseline, week 4', confidence: 'high', evidence: [] },
  therapeuticArea: { value: 'oncology', confidence: 'high', evidence: [] },
  deliveryLanguage: { value: 'zh-CN', confidence: 'high', evidence: [] },
  protocolVersion: { value: 'v3.0', confidence: 'high', evidence: [{ kind: 'protocol', locator: 'protocol.pdf#cover', digest: 'c'.repeat(64) }] },
  alsVersion: { value: 'v1.2', confidence: 'high', evidence: [{ kind: 'als', locator: 'als.xlsx#A1', digest: 'd'.repeat(64) }] },
};

/** 写阶段：登记并确认项目档案、捕获卡记录与非卡记录、激活卡记录、记录一条 Run 引用。 */
const writeFixture = async (path) => {
  // SQLite 裸连接退役：档案 draft 修订经 store 连接口直接落行（同 pg-store-parity 夹具），确认走服务面。
  const bootstrap = new KnowledgeStore(path);
  try {
    bootstrap.getConnection().execute(
      'INSERT INTO project_profiles(project_id,revision,document,input_digest,protocol_version,als_version,status,actor,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      ['proj-a', 1, canonical(profileDocument), '1'.repeat(64), 'v3.0', 'v1.2', 'draft', 'extractor-1', new Date().toISOString()],
    );
    bootstrap.confirmProjectProfile({ projectId: 'proj-a', revision: 1, actor: 'cra-1', reason: '低置信项已核对' });
  } finally {
    bootstrap.close();
  }
  const writer = new KnowledgeService(path, { safetyChecker: safeChecker });
  try {
    const card = writer.capture(writeCtx, cardSeed(CARD_ID));
    const plain = writer.capture(writeCtx, safeSeed(PLAIN_ID));
    const dispose = writer.registerValidator('p', suiteFor(card.knowledgeId, card.contentDigest, [...(card.claims ?? [])]));
    try {
      const receipt = await writer.validate(writeCtx, card.knowledgeId, card.revision, 'read-facts-suite', validator);
      assert.equal(receipt.state, 'ACTIVE');
    } finally {
      dispose();
    }
    const body = {
      context: writeCtx,
      records: [card, plain].map((record) => ({
        knowledgeId: record.knowledgeId, revision: record.revision, contentDigest: record.contentDigest,
      })),
    };
    const snapshot = { ...body, snapshotDigest: digest(body) };
    writer.cite(writeCtx, RUN_ID, snapshot, [
      { knowledgeId: card.knowledgeId, revision: card.revision, contentDigest: card.contentDigest },
      { knowledgeId: plain.knowledgeId, revision: plain.revision, contentDigest: plain.contentDigest },
    ], 'plugin:p');
    return { card, plain };
  } finally {
    writer.close();
  }
};

const setup = async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-read-facts-http-'));
  const path = join(root, 'knowledge.sqlite');
  const card = await writeFixture(path);
  // 只读服务：写连接已关闭，读路径不再持有写身份。
  const service = new KnowledgeService(path);
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: 'secret-token' }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const call = async (route, { kind, body } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer secret-token',
        'x-dsh-subject': 'ctl-1',
        'x-dsh-org': 'acme',
        'x-dsh-region': 'eu',
        ...(kind !== undefined ? { 'x-dsh-kind': kind } : {}),
      },
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, payload: await response.json() };
  };
  return { root, service, server, call, port, card };
};

const teardown = ({ root, service, server }) => {
  server.close();
  service.close();
  rmSync(root, { recursive: true, force: true });
};

test('/citations：runId 命中引用台账 → 200（locator/卡元数据/验证范围），体不合法 → 400', async () => {
  const ctx = await setup();
  try {
    const ok = await ctx.call('/citations', { kind: 'service', body: { runId: RUN_ID } });
    assert.equal(ok.status, 200);
    assert.equal(ok.payload.ok, true);
    assert.equal(ok.payload.result.items.length, 2);
    const cardFact = ok.payload.result.items.find((item) => item.knowledgeId === CARD_ID);
    assert.equal(cardFact.locator, `knowledge:${CARD_ID}@1`);
    assert.deepEqual(cardFact.edcFamilies, ['edc-a', 'edc-b']);
    assert.deepEqual(cardFact.pageSet, ['EC', 'FEC']);
    assert.equal(cardFact.validationScope, 'CONTENT_CLAIMS');
    const plainFact = ok.payload.result.items.find((item) => item.knowledgeId === PLAIN_ID);
    assert.equal('validationScope' in plainFact, false);
    const invalid = await ctx.call('/citations', { kind: 'service', body: {} });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.payload.error, 'KNOWLEDGE_CITATIONS_REQUEST_INVALID');
  } finally {
    teardown(ctx);
  }
});

test('/coverage-facts：appliesTo 展开事实行且非卡计入 skipped，pluginIds 形状不符 → 400', async () => {
  const ctx = await setup();
  try {
    const ok = await ctx.call('/coverage-facts', { kind: 'service', body: {} });
    assert.equal(ok.status, 200);
    assert.equal(ok.payload.ok, true);
    assert.equal(ok.payload.result.facts.length, 4);
    assert.equal(ok.payload.result.skipped, 1);
    assert.equal(ok.payload.result.facts.every((fact) => fact.knowledgeId === CARD_ID), true);
    assert.deepEqual([...new Set(ok.payload.result.facts.map((fact) => fact.state))], ['ACTIVE']);
    const invalid = await ctx.call('/coverage-facts', { kind: 'service', body: { pluginIds: 'p' } });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.payload.error, 'KNOWLEDGE_COVERAGE_FACTS_REQUEST_INVALID');
  } finally {
    teardown(ctx);
  }
});

test('/project-profile：confirmed 档案 → 200，未知项目 → 404 掩蔽，体不合法 → 400', async () => {
  const ctx = await setup();
  try {
    const ok = await ctx.call('/project-profile', { kind: 'service', body: { projectId: 'proj-a' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.payload.ok, true);
    assert.equal(ok.payload.result.revision, 1);
    assert.equal(ok.payload.result.status, 'confirmed');
    const missing = await ctx.call('/project-profile', { kind: 'service', body: { projectId: 'proj-zzz' } });
    assert.equal(missing.status, 404);
    assert.equal(missing.payload.error, 'KNOWLEDGE_PROJECT_PROFILE_NOT_FOUND');
    const invalid = await ctx.call('/project-profile', { kind: 'service', body: {} });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.payload.error, 'KNOWLEDGE_PROJECT_PROFILE_REQUEST_INVALID');
  } finally {
    teardown(ctx);
  }
});

test('HttpKnowledgeAccess 三个只读方法往返：与路由同形状，档案缺失抛错', async () => {
  const ctx = await setup();
  try {
    const access = new HttpKnowledgeAccess(`http://127.0.0.1:${ctx.port}`, { token: 'secret-token' });
    const subject = { actorId: 'ctl-1', kind: 'service', orgId: 'acme', region: 'eu' };
    assert.deepEqual(await access.runCitationFacts(RUN_ID, { ...subject, orgId: 'other' }), []);
    assert.deepEqual(await access.runCitationFacts(RUN_ID, { ...subject, region: 'other' }), []);
    const facts = await access.runCitationFacts(RUN_ID, subject);
    assert.equal(facts.length, 2);
    assert.equal(facts.find((fact) => fact.knowledgeId === CARD_ID).locator, `knowledge:${CARD_ID}@1`);
    const coverage = await access.coverageFacts({ actorId: 'ctl-1', kind: 'service', orgId: 'acme', region: 'eu' }, { pluginIds: ['p'] });
    assert.equal(coverage.facts.length, 4);
    assert.equal(coverage.skipped, 1);
    const profile = await access.projectProfile('proj-a');
    assert.equal(profile.revision, 1);
    assert.equal(profile.status, 'confirmed');
    await assert.rejects(() => access.projectProfile('proj-zzz'), /KNOWLEDGE_PROJECT_PROFILE_NOT_FOUND/);
  } finally {
    teardown(ctx);
  }
});
