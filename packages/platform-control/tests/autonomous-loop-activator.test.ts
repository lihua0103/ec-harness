// 学习闭环激活器（V2.1 统一知识库）：独立 QC ENDORSE 门槛、/unified/read → /unified/validate →
// 读回确认 → /unified/publish，缺判断 / 缺服务凭据 / 验证失败一律失败关闭。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLoopActivator, endorsementsOf } from '../src/learning/autonomous-loop-activator.js';
import type { AutonomousLearningLoopConfig } from '../src/learning/autonomous-learning-loop.js';

const judgment = (claims: string[], roleId = 'clinical.qc') => ({
  protocol: 'clinical-role-judgment/1',
  roles: [{ id: roleId, version: '2.0.0', claims: claims.map((claim) => ({ claim })) }],
});

const formation = {
  steps: [
    { stepId: 'independent-review', roleId: 'clinical.qc', state: 'DONE', runId: 'run-qc' },
  ],
};

const ENV = { DSH_KNOWLEDGE_SERVICE_TOKEN: 'service-token' };

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-activator-'));
  const candidatesPath = join(dir, 'round-R9-candidates.json');
  const activationPath = join(dir, 'round-R9-activation.json');
  writeFileSync(candidatesPath, JSON.stringify([{ knowledgeId: 'k1', revision: 1, roleId: 'clinical.dm' }]));
  const config = (overrides: Partial<AutonomousLearningLoopConfig> = {}): AutonomousLearningLoopConfig => ({
    loopId: 'loop-act',
    projectId: 'proj-loop',
    appId: 'ec.dvp',
    appVersion: '0.0.1',
    generationScenarioId: 'dvp.produce',
    learningScenarioId: 'dvp.distill',
    targetOverallRatio: 0.8,
    maxRounds: 2,
    context: {},
    generationGoalTemplate: 'g',
    learningGoalTemplate: 'l',
    activator: {
      candidatesPathTemplate: candidatesPath,
      activationPathTemplate: activationPath,
      knowledgeBaseUrl: 'http://knowledge.test',
    },
    ...overrides,
  });
  return { dir, candidatesPath, activationPath, config };
};

interface FetchCall { url: string; headers: Record<string, string>; bodyText: string }

const response = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

const activateInput = (config: AutonomousLearningLoopConfig, reviewJudgment: unknown) => ({
  config,
  state: { schema: 'dsh.autonomous-learning-loop/1' as const, loopId: config.loopId, phase: 'ACTIVATING' as const, currentRound: 1, rounds: [], createdAt: 't', updatedAt: 't', revision: 1 },
  round: { round: 1, startedAt: 't' },
  formation,
  context: { roundTag: 'R9' },
  reviewJudgment,
});

test('endorsed candidate flows through unified read → validate → reread confirm → publish', async () => {
  const { dir, activationPath, config } = setup();
  try {
    let confirmationState = 'UNVERIFIED';
    const calls: FetchCall[] = [];
    const validated: { body: Record<string, unknown> | null } = { body: null };
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
      const bodyText = String(init?.body ?? '');
      calls.push({ url: target, headers, bodyText });
      if (target.endsWith('/unified/read')) {
        return response(200, { ok: true, result: { knowledgeId: 'k1', revision: 1, status: 'ACTIVE', confirmationState } });
      }
      if (target.endsWith('/unified/validate')) {
        validated.body = JSON.parse(bodyText) as Record<string, unknown>;
        confirmationState = 'VERIFIED';
        return response(200, { ok: true, result: { outcome: 'PASSED', state: 'VERIFIED' } });
      }
      if (target.endsWith('/unified/publish')) {
        return response(200, { ok: true, result: { version: 2, watermark: 0, entries: 1, templates: 0 } });
      }
      return response(404, { ok: false });
    }) as unknown as typeof fetch;
    const activator = createLoopActivator({
      knowledgeBaseUrl: 'http://knowledge.test', fetchImpl: fakeFetch, env: ENV,
    });
    const out = await activator.activate(activateInput(config(), judgment(['[ENDORSE] k1@1 方法可迁移'])));
    assert.equal(out.activated, 1);
    assert.equal(out.withheld, 0);
    assert.equal(out.failureCode, undefined);
    assert.equal(calls.filter((c) => c.url.endsWith('/unified/read')).length, 2, '验证前后各读回一次确认');
    assert.equal(calls.filter((c) => c.url.endsWith('/unified/validate')).length, 1);
    assert.equal(calls.filter((c) => c.url.endsWith('/unified/publish')).length, 1);
    assert.ok(calls.every((c) => c.headers.authorization === 'Bearer service-token'), '统一库服务凭据');
    assert.deepEqual(validated.body?.knowledgeId, 'k1');
    assert.deepEqual(validated.body?.revision, 1);
    assert.equal(typeof validated.body?.exitEvidence, 'string');
    assert.match(String(validated.body?.exitEvidence), /qc-endorse:run-qc:k1@1/);
    const report = JSON.parse(readFileSync(activationPath, 'utf8')) as { activated: number; results: Array<{ outcome: string }> };
    assert.equal(report.activated, 1);
    assert.equal(report.results[0]?.outcome, 'ACTIVATED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('already VERIFIED unified entry is counted activated without re-validation and still publishes', async () => {
  const { dir, config } = setup();
  try {
    const calls: string[] = [];
    const fakeFetch = (async (url: string | URL | Request) => {
      const target = String(url);
      calls.push(target);
      if (target.endsWith('/unified/read')) return response(200, { result: { knowledgeId: 'k1', revision: 1, status: 'ACTIVE', confirmationState: 'VERIFIED' } });
      if (target.endsWith('/unified/publish')) return response(200, { result: { version: 2 } });
      return response(404, { ok: false });
    }) as unknown as typeof fetch;
    const activator = createLoopActivator({ knowledgeBaseUrl: 'http://knowledge.test', fetchImpl: fakeFetch, env: ENV });
    const out = await activator.activate(activateInput(config(), judgment(['[ENDORSE] k1@1 ok'])));
    assert.equal(out.activated, 1);
    assert.equal(out.failureCode, undefined);
    assert.equal(calls.filter((c) => c.endsWith('/unified/validate')).length, 0);
    assert.equal(calls.filter((c) => c.endsWith('/unified/publish')).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing independent QC judgment fails closed without touching the knowledge service', async () => {
  const { dir, config } = setup();
  try {
    let fetched = 0;
    const fakeFetch = (async () => { fetched += 1; return response(500, {}); }) as unknown as typeof fetch;
    const activator = createLoopActivator({ knowledgeBaseUrl: 'http://knowledge.test', fetchImpl: fakeFetch, env: ENV });
    const out = await activator.activate(activateInput(config({
      activator: { candidatesPathTemplate: join(dir, 'round-R9-candidates.json'), activationPathTemplate: join(dir, 'act.json') },
    }), undefined));
    assert.equal(out.failureCode, 'REVIEW_JUDGMENT_MISSING');
    assert.equal(out.activated, 0);
    assert.equal(fetched, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('only clinical.qc ENDORSE counts; explicit concerns are withheld without failure, other roles cannot endorse', async () => {
  const set = endorsementsOf({
    roles: [
      { id: 'clinical.dm', claims: [{ claim: '[ENDORSE] k1@1 自荐无效' }] },
      { id: 'clinical.qc', claims: [{ claim: '[CONCERN] k2@1 证据不足' }] },
    ],
  });
  assert.equal(set.endorsed.has('k1@1'), false);
  assert.equal(set.concerns.get('k2@1'), 'CONCERN');
  assert.deepEqual(set.reviewerRoleIds, ['clinical.dm', 'clinical.qc']);

  const { dir, config } = setup();
  try {
    let fetched = 0;
    const fakeFetch = (async () => { fetched += 1; return response(500, {}); }) as unknown as typeof fetch;
    const activator = createLoopActivator({ knowledgeBaseUrl: 'http://knowledge.test', fetchImpl: fakeFetch, env: ENV });
    const out = await activator.activate(activateInput(config({
      activator: { candidatesPathTemplate: join(dir, 'round-R9-candidates.json'), activationPathTemplate: join(dir, 'act.json') },
    }), judgment(['[CONCERN] k1@1 需要更多证据'])));
    assert.equal(out.activated, 0);
    assert.equal(out.withheld, 1);
    assert.equal(out.failureCode, undefined);
    assert.equal(fetched, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('judgment without clinical.qc role is rejected as REVIEWER_ROLE_INVALID', async () => {
  const { dir, config } = setup();
  try {
    let fetched = 0;
    const fakeFetch = (async () => { fetched += 1; return response(500, {}); }) as unknown as typeof fetch;
    const activator = createLoopActivator({ knowledgeBaseUrl: 'http://knowledge.test', fetchImpl: fakeFetch, env: ENV });
    const out = await activator.activate(activateInput(config(), judgment(['[ENDORSE] k1@1 ok'], 'clinical.dm')));
    assert.equal(out.failureCode, 'REVIEWER_ROLE_INVALID');
    assert.equal(fetched, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing service credential fails closed before any knowledge call', async () => {
  const { dir, config } = setup();
  try {
    const calls: string[] = [];
    const fakeFetch = (async (url: string | URL | Request) => { calls.push(String(url)); return response(404, { ok: false }); }) as unknown as typeof fetch;
    const activator = createLoopActivator({ knowledgeBaseUrl: 'http://knowledge.test', fetchImpl: fakeFetch, env: {} });
    const out = await activator.activate(activateInput(config({
      activator: { candidatesPathTemplate: join(dir, 'round-R9-candidates.json'), activationPathTemplate: join(dir, 'act.json') },
    }), judgment(['[ENDORSE] k1@1 ok'])));
    assert.equal(out.failureCode, 'SERVICE_CREDENTIAL_MISSING');
    assert.equal(calls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validation not PASSED leaves the candidate unactivated and reports ACTIVATION_FAILED', async () => {
  const { dir, config } = setup();
  try {
    const calls: string[] = [];
    const fakeFetch = (async (url: string | URL | Request) => {
      const target = String(url);
      calls.push(target);
      if (target.endsWith('/unified/read')) return response(200, { result: { knowledgeId: 'k1', revision: 1, status: 'ACTIVE', confirmationState: 'UNVERIFIED' } });
      if (target.endsWith('/unified/validate')) return response(200, { result: { outcome: 'FAILED', state: 'FAILED' } });
      return response(404, { ok: false });
    }) as unknown as typeof fetch;
    const activator = createLoopActivator({ knowledgeBaseUrl: 'http://knowledge.test', fetchImpl: fakeFetch, env: ENV });
    const out = await activator.activate(activateInput(config(), judgment(['[ENDORSE] k1@1 ok'])));
    assert.equal(out.failureCode, 'ACTIVATION_FAILED');
    assert.equal(out.activated, 0);
    assert.equal(calls.filter((c) => c.endsWith('/unified/publish')).length, 0);
    const report = JSON.parse(readFileSync(join(dir, 'round-R9-activation.json'), 'utf8')) as { results: Array<{ outcome: string }> };
    assert.equal(report.results[0]?.outcome, 'VALIDATE_FAILED_200');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
