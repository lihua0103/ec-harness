/** WP-13 决定包收件箱视图模型的展示判定：钉死需求书 AUT-04 的三条判据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DecisionPackageView } from '../src/api.js';
import {
  canDecide,
  decideBlocker,
  escalationSummary,
  evidenceRefs,
  isExpired,
  isOpen,
  statusLabelKey,
} from '../src/view-models/decision-inbox.js';

const NOW = Date.parse('2026-12-10T08:00:00.000Z');

const view = (patch: Partial<DecisionPackageView> = {}, body: Partial<DecisionPackageView['package']> = {}): DecisionPackageView => ({
  packageId: 'pkg-1',
  runId: 'run-1',
  workId: 'work-1',
  scenarioId: 'sc-1',
  subject: '放行第 2 批数据',
  status: 'PENDING',
  level: 1,
  validUntil: '2026-12-11T08:00:00.000Z',
  createdAt: '2026-12-10T07:00:00.000Z',
  updatedAt: '2026-12-10T07:00:00.000Z',
  ...patch,
  package: {
    evidence: [{ ref: 'artifact:plan@3', label: '计划第 3 版' }],
    options: [{ id: 'approve', description: '按推荐放行' }],
    recommendation: '按推荐放行',
    counterEvidence: [{ ref: 'issue:iss-7', label: '字段缺注' }],
    rejectedOptions: ['延后到下一批'],
    validUntil: '2026-12-11T08:00:00.000Z',
    waitPolicy: 'escalate-after-4h',
    routing: { postId: 'post-data-owner', level: 1, assignees: ['alice'], escalatedAt: [] },
    defaultAction: 'view-evidence',
    ...body,
  },
});

test('AUT-04：默认动作是查看证据——未勾选已查看证据就不能裁决', () => {
  assert.equal(decideBlocker(view(), { evidenceSeen: false, now: NOW }), 'panel.decision.blocked.evidence');
  assert.equal(canDecide(view(), { evidenceSeen: false, now: NOW }), false);
  assert.equal(canDecide(view(), { evidenceSeen: true, now: NOW }), true);
});

test('AUT-04：缺反方证据的包不能提交，即使已查看证据', () => {
  const noCounter = view({}, { counterEvidence: [] });
  assert.equal(decideBlocker(noCounter, { evidenceSeen: true, now: NOW }), 'panel.decision.blocked.counterEvidence');
  assert.equal(canDecide(noCounter, { evidenceSeen: true, now: NOW }), false);
});

test('已关闭、已到期与已过有效期的包都不能裁决，关闭优先于到期', () => {
  for (const status of ['DECIDED', 'WITHDRAWN'] as const) {
    assert.equal(decideBlocker(view({ status }), { evidenceSeen: true, now: NOW }), 'panel.decision.blocked.closed');
    assert.equal(isOpen(view({ status })), false);
  }
  assert.equal(isOpen(view({ status: 'ESCALATED' })), true);
  const expired = view({ status: 'EXPIRED', validUntil: null });
  assert.equal(isExpired(expired, NOW), true);
  assert.equal(decideBlocker(expired, { evidenceSeen: true, now: NOW }), 'panel.decision.blocked.closed');
  const past = view({ validUntil: '2026-12-10T07:59:59.000Z' });
  assert.equal(isExpired(past, NOW), true);
  assert.equal(decideBlocker(past, { evidenceSeen: true, now: NOW }), 'panel.decision.blocked.expired');
  const future = view({ validUntil: '2026-12-10T09:00:00.000Z' });
  assert.equal(isExpired(future, NOW), false);
});

test('有效期缺失或不可解析时不当作到期，如实交给控制面判定', () => {
  assert.equal(isExpired(view({ validUntil: null }), NOW), false);
  assert.equal(isExpired(view({ validUntil: 'not-a-time' }), NOW), false);
});

test('状态文案键五态各一，不改写控制面状态', () => {
  const keys = (['PENDING', 'ESCALATED', 'DECIDED', 'EXPIRED', 'WITHDRAWN'] as const).map((status) =>
    statusLabelKey(view({ status })));
  assert.deepEqual(keys, [
    'panel.decision.status.PENDING',
    'panel.decision.status.ESCALATED',
    'panel.decision.status.DECIDED',
    'panel.decision.status.EXPIRED',
    'panel.decision.status.WITHDRAWN',
  ]);
});

test('升级摘要保留层级、岗位、现任与逐次升级时刻，改派记录原样带出', () => {
  const escalated = view({ level: 2 }, {
    routing: {
      postId: 'post-project-owner',
      level: 2,
      assignees: ['alice', 'bob'],
      escalatedAt: ['2026-12-10T07:30:00.000Z'],
      manualDispatch: { actor: 'carol', at: '2026-12-10T07:40:00.000Z', reason: '原负责人休假' },
    },
  });
  const summary = escalationSummary(escalated);
  assert.equal(summary.level, 2);
  assert.equal(summary.postId, 'post-project-owner');
  assert.deepEqual(summary.assignees, ['alice', 'bob']);
  assert.deepEqual(summary.escalatedAt, ['2026-12-10T07:30:00.000Z']);
  assert.deepEqual(summary.manualDispatch, { actor: 'carol', at: '2026-12-10T07:40:00.000Z', reason: '原负责人休假' });
  assert.equal(escalationSummary(view()).manualDispatch, null);
});

test('正方与反方证据合并成一份可定位清单，同一引用不重复列且标 both', () => {
  const lines = evidenceRefs(view({}, {
    evidence: [{ ref: 'artifact:plan@3', label: '计划第 3 版' }, { ref: 'artifact:audit@1' }],
    counterEvidence: [{ ref: 'issue:iss-7', label: '字段缺注' }, { ref: 'artifact:audit@1', label: '审计摘要' }],
  }));
  assert.deepEqual(lines, [
    { ref: 'artifact:plan@3', label: '计划第 3 版', side: 'for' },
    { ref: 'artifact:audit@1', label: '审计摘要', side: 'both' },
    { ref: 'issue:iss-7', label: '字段缺注', side: 'against' },
  ]);
});
