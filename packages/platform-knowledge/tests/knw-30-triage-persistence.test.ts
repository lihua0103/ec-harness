// KNW-30：分诊决定持久化——recordTriageDecision 过闸门后落库并可回读；未授权主体被拒且零写；
// captureFromProjection 未显式给 adoption 时按事件个案读持久化记录过采用门；无记录时行为不变；
// PG 侧临时库建表 + UPSERT + 回读（跑完 DROP 并核对）。
// 全部为合成数据：个案、主体、计划均为编造，不指向任何真实项目或规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { KnowledgeService, KnowledgeStore, createKnowledgeServiceServer, headerIdentityAuthenticator } from '../src/index.ts';

const ctx = { pluginId: 'p', projectId: 'PROJ-KNW30' };
const AT = '2026-12-11T00:00:00.000Z';

const decisionOf = (caseId: string, patch: Record<string, unknown> = {}) => ({
  caseId,
  category: 'transferable-experience' as const,
  decidedBy: { subject: 'agent-independent', independent: true },
  planId: 'plan-1',
  reasons: ['synthetic-reason'],
  at: AT,
  ...patch,
});

const fullAdoption = { deprojected: true, deduplicated: true, independentlyVerified: true, audiencePublished: true };

function withService<T>(action: (service: KnowledgeService, path: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw30-triage-'));
  const path = join(root, 'knowledge.sqlite');
  const service = new KnowledgeService(path);
  try {
    return action(service, path);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const signal = (eventId: string, caseId: string) => ({
  event: {
    eventId,
    contributor: 'platform-control',
    projectionVersion: 'l01/1',
    kind: 'run.failed' as const,
    runId: `run-${eventId}`,
    caseId,
  },
  disposition: 'PENDING_ANALYSIS' as const,
});

test('KNW-30：合规分诊决定落库并可回读', () => {
  withService((service, path) => {
    const stored = service.recordTriageDecision({
      decision: decisionOf('case-store-1'),
      authorizedSubjects: ['agent-independent'],
      approvedPlanIds: ['plan-1'],
      adoption: fullAdoption,
    });
    assert.equal(stored.caseId, 'case-store-1');
    const reader = new KnowledgeStore(path);
    try {
      assert.deepEqual(reader.triageDecisionGet('case-store-1'), {
        caseId: 'case-store-1',
        category: 'transferable-experience',
        decidedBy: { subject: 'agent-independent', independent: true },
        planId: 'plan-1',
        reasons: ['synthetic-reason'],
        deprojected: true,
        deduplicated: true,
        independentlyVerified: true,
        audiencePublished: true,
        at: AT,
        createdAt: stored.createdAt,
      });
    } finally {
      reader.close();
    }
  });
});

test('KNW-30：未授权主体被拒且不落库', () => {
  withService((service, path) => {
    assert.throws(
      () => service.recordTriageDecision({
        decision: decisionOf('case-denied-1', { decidedBy: { subject: 'agent-rogue', independent: true } }),
        authorizedSubjects: ['agent-independent'],
        approvedPlanIds: ['plan-1'],
        adoption: fullAdoption,
      }),
      /KNOWLEDGE_TRIAGE_REJECTED:TRIAGE_NOT_AUTHORIZED/,
    );
    const reader = new KnowledgeStore(path);
    try {
      assert.equal(reader.triageDecisionGet('case-denied-1'), undefined, '被拒决定不得落库');
    } finally {
      reader.close();
    }
  });
});

test('KNW-30：未传 adoption 时按持久化记录过采用门（合规放行、不合规拒绝）', () => {
  withService((service) => {
    service.recordTriageDecision({
      decision: decisionOf('case-pass-1'),
      authorizedSubjects: ['agent-independent'],
      approvedPlanIds: ['plan-1'],
      adoption: fullAdoption,
    });
    service.recordTriageDecision({
      decision: decisionOf('case-block-1', { category: 'personal-preference' }),
      authorizedSubjects: ['agent-independent'],
      approvedPlanIds: ['plan-1'],
      adoption: fullAdoption,
    });
    const passed = service.captureFromProjection(ctx, signal('e-knw30-pass', 'case-pass-1'));
    assert.equal(passed.reason, undefined, '合规记录应放行开案');
    const blocked = service.captureFromProjection(ctx, signal('e-knw30-block', 'case-block-1'));
    assert.equal(blocked.reason, 'TRIAGE_NOT_TRANSFERABLE', '不合规记录返回稳定拒绝码');
    assert.equal(service.learningCases(ctx).length, 1, '被拒个案不开案');
  });
});

test('KNW-30：无持久化记录时保持既有开案行为', () => {
  withService((service) => {
    const out = service.captureFromProjection(ctx, signal('e-knw30-missing', 'case-missing-1'));
    assert.equal(out.reason, undefined);
    assert.equal(service.learningCases(ctx).length, 1, '无记录不猜，保持既有行为');
  });
});

// PG 侧临时库：与包内既有 PG 合同测试同一范式（psql 建库/删库、生成器产出的 knowledge-schema.sql）。
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PSQL = 'C:/Program Files/PostgreSQL/18/bin/psql.exe';
const PG_SCHEMA = join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
const PG_DATABASE = `knwtriage_${randomBytes(4).toString('hex')}`;
const pgEnv = { ...process.env, PGPASSWORD: '123456' };

function psql(args: string[]): string {
  const result = spawnSync(PSQL, ['-h', '127.0.0.1', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', ...args], {
    env: pgEnv,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `psql ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

test('KNW-30：PG 临时库建表 + UPSERT + 回读，跑完 DROP 并核对', () => {
  try {
    psql(['-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${PG_DATABASE} WITH (FORCE)`]);
    psql(['-d', 'postgres', '-c', `CREATE DATABASE ${PG_DATABASE}`]);
    psql(['-d', PG_DATABASE, '-f', PG_SCHEMA]);
    const insert = (category: string, verified: number) =>
      psql([
        '-d', PG_DATABASE, '-c',
        `INSERT INTO knowledge_triage_decisions(case_id,category,decided_by_subject,decided_by_independent,plan_id,reasons_json,deprojected,deduplicated,independently_verified,audience_published,decided_at,created_at)
         VALUES('case-pg-1','${category}','agent-independent',1,'plan-1','["r1"]',1,1,${verified},1,'${AT}','${AT}')
         ON CONFLICT(case_id) DO UPDATE SET category=excluded.category, independently_verified=excluded.independently_verified`,
      ]);
    insert('personal-preference', 0);
    insert('transferable-experience', 1);
    const row = psql(['-d', PG_DATABASE, '-At', '-c',
      "SELECT case_id || '|' || category || '|' || independently_verified FROM knowledge_triage_decisions",
    ]).trim();
    assert.equal(row, 'case-pg-1|transferable-experience|1', 'UPSERT 覆盖为最新决定且只有一行');
  } finally {
    psql(['-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${PG_DATABASE} WITH (FORCE)`]);
  }
  const left = psql(['-d', 'postgres', '-At', '-c', `SELECT count(*) FROM pg_database WHERE datname='${PG_DATABASE}'`]).trim();
  assert.equal(left, '0', '临时库已删除');
});

test('KNW-30：POST /triage/decisions operator 落库，员工主体 403，缺参 400', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw30-http-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'));
  const server = createKnowledgeServiceServer({ service, authenticator: headerIdentityAuthenticator({ token: 'secret-token' }) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const call = async (kind: string | undefined, body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}/triage/decisions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer secret-token',
        'x-dsh-subject': 'triage-agent',
        ...(kind !== undefined ? { 'x-dsh-kind': kind } : {}),
      },
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, payload: await response.json() };
  };
  try {
    const body = { decision: decisionOf('case-http-1'), authorizedSubjects: ['agent-independent'], approvedPlanIds: ['plan-1'], adoption: fullAdoption };
    const ok = await call('operator', body);
    assert.equal(ok.status, 200);
    assert.equal(ok.payload.result.caseId, 'case-http-1');
    const forbidden = await call('employee', body);
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.payload.error, 'KNOWLEDGE_TRIAGE_NOT_ALLOWED');
    const invalid = await call('operator', { decision: { caseId: 'case-http-2' } });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.payload.error, 'KNOWLEDGE_TRIAGE_INPUT_INVALID');
  } finally {
    server.close();
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
