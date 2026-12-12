/** KNW-01/KNW-30 接线回归：检索路径按卡片 appliesTo 声明收窄；学习信号开案前过采用门。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, KnowledgeStore, type AdoptionEligibility } from '../lib/index.js';

const PLUGIN = 'p';
const ctx = { pluginId: PLUGIN, projectId: 'PROJ-A' };

const card = (edcFamilies: string[]) => ({
  scenarioFamily: 'rule-design',
  appliesTo: { pageSet: ['EC'], edcFamilies },
  evidenceSlots: [{ slot: 'rule-source', sourcePriority: ['protocol'], requiredWhen: 'always' }],
  triage: [{ page: 'EC', rule: 'rule-1' }],
  conflictsWith: [],
});

const draft = (id: string, edcFamilies: string[], edc: string[]) => ({
  knowledgeId: id, scope: 'plugin' as const, pluginId: PLUGIN, kind: 'technical_method' as const,
  title: `${id} report method`, problemSignal: '信号', cause: '原因', method: '方法文本',
  scenarios: [] as string[], edc, topics: ['row-logic'],
  preconditions: [] as string[], notApplicable: [] as string[], counterexamples: [] as string[], sources: [] as string[],
  cardMeta: card(edcFamilies),
});

function withService<T>(action: (service: KnowledgeService, path: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw0130-'));
  const path = join(root, 'knowledge.sqlite');
  const service = new KnowledgeService(path);
  try {
    return action(service, path);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function seed(path: string, entries: Array<[string, string[], string[]]>) {
  const writer = new KnowledgeStore(path);
  try {
    for (const [id, families, edc] of entries) {
      writer.insert(draft(id, families, edc), 0);
      writer.setState(id, 1, 'ACTIVE', '测试激活');
    }
  } finally {
    writer.close();
  }
}

const ids = (result: { items: Array<{ knowledgeId: string }> }) =>
  result.items.map((item) => item.knowledgeId).sort();

test('KNW-01: 带 EDC 上下文时按 appliesTo 声明过滤非适用记录（声明优先于旧式 edc 标签）', () => {
  withService((service, path) => {
    seed(path, [
      ['edc-rave', ['rave'], ['zelta']],
      ['edc-any', ['any'], ['zelta']],
    ]);
    const scoped = service.search({ ...ctx, edc: 'zelta' }, { states: ['ACTIVE'] });
    assert.deepEqual(ids(scoped), ['edc-any'], '声明 rave 的卡片被排除，any 通配保留');
    const queried = service.search({ ...ctx, edc: 'zelta' }, { query: 'report', states: ['ACTIVE'] });
    assert.deepEqual(ids(queried), ['edc-any'], '全文检索路径同样按声明收窄');
  });
});

test('KNW-01: 不带 EDC 上下文时结果不变', () => {
  withService((service, path) => {
    seed(path, [
      ['edc-rave', ['rave'], ['zelta']],
      ['edc-any', ['any'], ['zelta']],
    ]);
    assert.deepEqual(ids(service.search(ctx, { states: ['ACTIVE'] })), ['edc-any', 'edc-rave']);
  });
});

const signalCtx = { pluginId: PLUGIN, projectId: 'PROJ-A', orgId: 'org-a', region: 'cn' };
const event = (eventId: string) => ({
  event: {
    eventId,
    contributor: 'platform-control',
    projectionVersion: 'l01/1',
    kind: 'run.failed' as const,
    runId: `run-${eventId}`,
  },
  disposition: 'PENDING_ANALYSIS' as const,
});

const eligibility = (patch: Partial<AdoptionEligibility> = {}): AdoptionEligibility => ({
  caseId: 'case-1',
  category: 'transferable-experience',
  deprojected: true,
  deduplicated: true,
  independentlyVerified: true,
  audiencePublished: true,
  ...patch,
});

test('KNW-30: 分诊采用门未过时不开案并返回稳定原因', () => {
  withService((service) => {
    const out = service.captureFromProjection(signalCtx, {
      ...event('e-gate-block'),
      adoption: eligibility({ category: 'personal-preference' }),
    });
    assert.equal(out.reason, 'TRIAGE_NOT_TRANSFERABLE');
    assert.equal(service.learningCases(signalCtx).length, 0, '门未过不开案');
  });
});

test('KNW-30: 采用门通过时正常开案', () => {
  withService((service) => {
    const out = service.captureFromProjection(signalCtx, {
      ...event('e-gate-pass'),
      adoption: eligibility(),
    });
    assert.equal(out.reason, undefined);
    const cases = service.learningCases(signalCtx);
    assert.equal(cases.length, 1);
    assert.equal(cases[0].hypothesisKey, 'FAILED');
  });
});
