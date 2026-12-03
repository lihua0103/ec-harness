/** DSH-001 control-plane scope after the L01 boundary:
 *  legacy free-form case writes are closed; historical rows are read from the store and every
 *  explicit project read/write still goes through policy. Absent projectId means project-less
 *  records only (never an all-project wildcard). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { AuthorizationError, LocalOperatorPolicy, type PlatformPolicy, type Principal } from '../src/policy.js';
import { InProcessKnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { KnowledgeStore } from '@ec-clinical/platform-knowledge/store';
import type { LearningCaseRecord } from '@ec-clinical/platform-knowledge/learning';

const operator: Principal = { actorId: 'session:learning-scope', kind: 'operator' };
const event = (id: string) => ({
  eventId: id,
  contributor: 'tester',
  projectionVersion: '1',
  kind: 'run.failed' as const,
  runId: `run-${id}`,
  inputDigest: 'a'.repeat(64),
});

interface Rig {
  root: string;
  knowledgePath: string;
  knowledge: KnowledgeService;
  service: PlatformControlService;
  close(): void;
}

const setup = (policy: PlatformPolicy = new LocalOperatorPolicy({ allowedProjects: ['PROJ-A'] })): Rig => {
  const root = mkdtempSync(join(tmpdir(), 'ctrl-learning-scope-'));
  const knowledgePath = join(root, 'knowledge.sqlite');
  const knowledge = new KnowledgeService(knowledgePath);
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, policy);
  service.setKnowledgeAccess(new InProcessKnowledgeAccess(knowledge));
  return {
    root,
    knowledgePath,
    knowledge,
    service,
    close: () => {
      service.close();
      knowledge.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

const seedCase = (rig: Rig, projectId: string | undefined, eventId: string, hypothesisKey: string): LearningCaseRecord => {
  const store = new KnowledgeStore(rig.knowledgePath);
  const now = new Date().toISOString();
  const record: LearningCaseRecord = {
    caseId: randomUUID(),
    orgId: '',
    region: '',
    pluginId: 'dm-dvp',
    ...(projectId !== undefined ? { projectId } : {}),
    sourceEvent: event(eventId),
    hypothesisKey,
    status: 'PENDING',
    createdAt: now,
    updatedAt: now,
  };
  try {
    store.learningCaseInsert(record);
    return record;
  } finally {
    store.close();
  }
};

test('case open is the learning entry (ADR-0005 D2) while the legacy draft path stays closed; an explicit authorized project still reads its historical rows', async () => {
  const rig = setup();
  try {
    // ADR-0005 D2：开案是合法的学习入口（只记标识与结局）；旧 draft 投影路径保持关闭。
    assert.throws(
      () => rig.knowledge.captureFromProjection({ pluginId: 'dm-dvp', projectId: 'PROJ-A' }, {
        event: event('closed'),
        draft: { knowledgeId: 'x' },
      } as never),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    const opened = rig.knowledge.learningCaseOpen({ pluginId: 'dm-dvp', projectId: 'PROJ-A' }, {
      sourceEvent: event('opened'), hypothesisKey: 'PENDING_ANALYSIS',
    });
    assert.equal(opened.case.status, 'PENDING');
    seedCase(rig, 'PROJ-A', 'e1', 'h1');
    seedCase(rig, 'PROJ-B', 'e2', 'h1');

    const items = await rig.service.learningCasesList(operator, { pluginId: 'dm-dvp', projectId: 'PROJ-A' });
    assert.equal(items.length, 2, 'the opened case and the seeded PROJ-A case are both visible');
    assert.ok(items.every((item) => item.projectId === 'PROJ-A'));

    assert.throws(
      () => rig.service.learningCasesList(operator, { pluginId: 'dm-dvp', projectId: 'PROJ-B' }),
      (error: unknown) => error instanceof AuthorizationError,
      'a forged/unauthorized project must be denied by policy',
    );
  } finally {
    rig.close();
  }
});

test('explicit project pagination is filtered before LIMIT', async () => {
  const rig = setup();
  try {
    seedCase(rig, 'PROJ-A', 'e1', 'h1');
    seedCase(rig, 'PROJ-A', 'e2', 'h2');
    const caseB = seedCase(rig, 'PROJ-B', 'e3', 'h3');
    const items = await rig.service.learningCasesList(operator, { pluginId: 'dm-dvp', projectId: 'PROJ-A', limit: 1 });
    assert.equal(items.length, 1);
    assert.notEqual(items[0]?.caseId, caseB.caseId);
    assert.equal(items[0]?.projectId, 'PROJ-A');
  } finally {
    rig.close();
  }
});

test('cross-project dispose/propose stays masked; case open is project-scoped (ADR-0005 D2)', async () => {
  const rig = setup();
  try {
    const caseB = seedCase(rig, 'PROJ-B', 'e3', 'h1');
    assert.throws(
      () => rig.service.learningCaseDispose(operator, {
        pluginId: 'dm-dvp', projectId: 'PROJ-A', caseId: caseB.caseId, disposition: 'NO_REUSABLE',
      }),
      /LEARNING_CASE_NOT_FOUND/,
    );
    assert.throws(
      () => rig.service.learningProposeFromCase(operator, {
        pluginId: 'dm-dvp', projectId: 'PROJ-A', caseId: caseB.caseId,
        contributionConfirmed: true, idempotencyKey: 'k-ctrl', draft: {},
      }),
      /LEARNING_CASE_NOT_FOUND/,
    );
    // 开案按传入项目作用域落库：PROJ-A 上下文开出的案不进 PROJ-B 的可见集合。
    const opened = await rig.service.learningCaseOpen(operator, {
      pluginId: 'dm-dvp', projectId: 'PROJ-A', sourceEvent: event('e9'), hypothesisKey: 'PENDING_ANALYSIS',
    });
    assert.equal(opened.case.projectId, 'PROJ-A');
    const visible = await rig.service.learningCasesList(operator, { pluginId: 'dm-dvp', projectId: 'PROJ-A' });
    assert.deepEqual(visible.map((item) => item.caseId), [opened.case.caseId]);
  } finally {
    rig.close();
  }
});

test('absent projectId selects project-less rows only, never an all-project wildcard', async () => {
  const rig = setup(new LocalOperatorPolicy());
  try {
    seedCase(rig, undefined, 'e1', 'h1');
    seedCase(rig, 'PROJ-A', 'e2', 'h1');
    seedCase(rig, 'PROJ-B', 'e3', 'h1');
    const items = await rig.service.learningCasesList(operator, { pluginId: 'dm-dvp' });
    assert.equal(items.length, 1);
    assert.equal(items[0]?.projectId, undefined);
  } finally {
    rig.close();
  }
});
