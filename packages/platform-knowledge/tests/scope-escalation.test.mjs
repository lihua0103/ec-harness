// 模型/工具面（KnowledgeScopeBoundary）永远不能写入 shared：shared 对所有插件可见，
// 一个插件的运行不得借工具参数把自己的内容发布给全部插件。
// L01 之后工具面也只有受限合成抽象写入（captureSafeAbstract）；项目域写入整体关闭。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, KnowledgeScopeBoundary } from '../lib/index.js';
import { safeChecker, safeSeed, SAFE_ABSTRACTIONS } from './fixtures/safe-catalogue.mjs';
import { withLegacyStore, legacyDraft, seedLegacyRecord } from './fixtures/legacy-store.mjs';

const draft = (over = {}) => ({
  knowledgeId: 'p.method.note', scope: 'plugin', pluginId: 'p', kind: 'technical_method',
  title: 't', problemSignal: 's', cause: 'c', method: 'm', scenarios: [], edc: [], topics: [],
  preconditions: ['a'], notApplicable: [], counterexamples: ['b'], sources: ['c'], ...over,
});
const safeInput = () => ({
  schemaVersion: 1,
  idempotencyKey: randomUUID(),
  abstraction: structuredClone(SAFE_ABSTRACTIONS.generic),
});
const open = (name) => {
  const root = mkdtempSync(join(tmpdir(), `km-scope-${name}-`));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  return { root, service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};

const openCase = (service, projectId = 'proj-a', eventId = 'run-1') =>
  service.learningCaseOpen(
    { pluginId: 'p', projectId },
    { sourceEvent: { eventId, contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: eventId }, hypothesisKey: 'PENDING_ANALYSIS' },
  ).case.caseId;

test('boundary.capture refuses shared scope; nothing is written and other plugins stay blind', () => {
  const { service, close } = open('shared');
  try {
    const boundary = new KnowledgeScopeBoundary(service, { pluginId: 'p', allProjects: true });
    assert.throws(
      () => boundary.capture({}, draft({ scope: 'shared', pluginId: undefined })),
      /KNOWLEDGE_SCOPE_ESCALATION/,
    );
    assert.equal(service.search({ pluginId: 'p' }, { states: ['CANDIDATE'] }).total, 0, '被拒的候选没有落库');
    // 工具面的正向写入只有受限合成抽象：从 PENDING 个案提案，落插件域 CANDIDATE（ADR-0005 D3）。
    const caseId = openCase(service);
    const delivered = boundary.captureSafeAbstract({ projectId: 'proj-a' }, { ...safeInput(), sourceCaseId: caseId });
    assert.equal(delivered.status, 'DELIVERED');
    assert.equal(service.get({ pluginId: 'p' }, delivered.knowledgeId).state, 'CANDIDATE');
    assert.equal(service.search({ pluginId: 'p' }, { states: ['CANDIDATE'] }).total, 1);
    assert.equal(service.search({ pluginId: 'other' }, { states: ['CANDIDATE'] }).total, 0, 'plugin scope 对其他插件不可见');
    // 旧格式草稿（含 plugin 域）不能再经工具面写入。
    assert.throws(() => boundary.capture({}, draft()), /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/);
  } finally {
    close();
  }
});

test('project scope writes are closed; stored project records stay isolated to their project', () => {
  const root = mkdtempSync(join(tmpdir(), 'km-scope-project-'));
  const path = join(root, 'knowledge.sqlite');
  withLegacyStore(path, (store) => seedLegacyRecord(store, legacyDraft({
    knowledgeId: 'p.project.legacy', scope: 'project', pluginId: 'p', projectId: 'proj-a',
  })));
  const service = new KnowledgeService(path, { safetyChecker: safeChecker });
  try {
    const boundary = new KnowledgeScopeBoundary(service, { pluginId: 'p', allProjects: true });
    // 项目域/旧格式写入一律拒绝，且不落库。
    assert.throws(
      () => boundary.capture({}, draft({ scope: 'project', projectId: 'proj-a' })),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    assert.throws(
      () => boundary.capture({ projectId: 'proj-b' }, draft({ scope: 'project', projectId: 'proj-a' })),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    // 安全写入必须带来源个案（ADR-0005 D3）：项目域参数本身合法，缺 sourceCaseId 才是失败。
    assert.throws(
      () => boundary.captureSafeAbstract({ projectId: 'proj-a' }, safeInput()),
      /KNOWLEDGE_SOURCE_CASE_REQUIRED/,
      '安全写入必须从 PENDING 个案提案',
    );
    assert.equal(service.search({ pluginId: 'p', projectId: 'proj-a' }, { states: ['CANDIDATE'] }).items
      .filter((r) => r.knowledgeId === 'p.project.legacy').length, 1);
    assert.equal(service.search({ pluginId: 'p', projectId: 'proj-b' }, { states: ['CANDIDATE'] }).total, 0, '项目专属知识不跨项目');
    assert.equal(service.search({ pluginId: 'p' }, { states: ['CANDIDATE'] }).total, 0, '无项目上下文读不到项目专属知识');
    // plugin 域合成抽象仍可写入（带各自项目的来源个案），且不因项目上下文而跨项目泄漏。
    const caseA = openCase(service, 'proj-a', 'run-a');
    const delivered = boundary.captureSafeAbstract({ projectId: 'proj-a' }, { ...safeInput(), sourceCaseId: caseA });
    assert.equal(delivered.status, 'DELIVERED');
    const caseB = openCase(service, 'proj-b', 'run-b');
    const deliveredB = boundary.captureSafeAbstract({ projectId: 'proj-b' }, { ...safeInput(), sourceCaseId: caseB });
    assert.equal(deliveredB.status, 'DELIVERED');
    assert.equal(service.search({ pluginId: 'p', projectId: 'proj-a' }, { states: ['CANDIDATE'] }).total, 3);
    assert.equal(service.search({ pluginId: 'p', projectId: 'proj-b' }, { states: ['CANDIDATE'] }).total, 2);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
