/** KT-3：规则级采用账的控制面通道（dm_dvp_reconcile 的上报落点）。
 *  覆盖：recordRunRuleUsage 封闭形状入 usage outbox + 审计 RUN_RULE_USAGE_QUEUED；
 *  replayKnowledgeUsage 按 kind:'rules' 分流调到 access.recordRunRuleUsage；
 *  Run 不存在即拒绝（事实必须挂到既有 Run）。全部合成数据/临时目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import type { PlatformStore } from '../src/store.js';
import type { RunRepository } from '../src/runs.js';
import type { KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import { PlatformError } from '../src/registry.js';
import { draft } from './helpers.js';

const operator = { actorId: 'session:rule-usage', kind: 'operator' as const };

interface ServiceProbe {
  store: PlatformStore;
  runs: RunRepository;
}

const probe = (service: PlatformControlService): ServiceProbe =>
  service as unknown as ServiceProbe;

/** 合成规则对账载荷（封闭形状：标识 + 摘要，与 dm_dvp_reconcile 上报一致）。 */
const syntheticPayload = () => ({
  runId: '',
  matrixDigest: 'c'.repeat(64),
  rules: [
    {
      ruleId: 'EC-VISIT-001',
      artifactRef: { sha256: 'a'.repeat(64), page: 'Edit Checks', rowKey: 'EC-VISIT-001' } as const,
      knowledgeRefs: [
        { knowledgeId: 'dm-dvp.visits.evidence', revision: 1, contentDigest: 'b'.repeat(64) },
        { knowledgeId: 'dm-dvp.firewhen.dialect', revision: 1, contentDigest: 'd'.repeat(64) },
      ],
    },
    {
      ruleId: 'EC-FIELD-003',
      artifactRef: null,
      knowledgeRefs: [{ knowledgeId: 'dm-dvp.template.columns', revision: 2, contentDigest: 'e'.repeat(64) }],
    },
  ],
});

interface ControlFixture {
  service: PlatformControlService;
  runId: string;
  received: Array<{ runId: string; matrixDigest: string; rules: unknown[] }>;
  cleanup: () => void;
}

/** 控制面 + 真实 Run + 记录型 knowledge access 桩（recordRunRuleUsage / recordRunUsage 双方法）。 */
function fixture(): ControlFixture {
  const root = mkdtempSync(join(tmpdir(), 'rule-usage-'));
  const received: Array<{ runId: string; matrixDigest: string; rules: unknown[] }> = [];
  const fakeAccess = {
    recordRunUsage: async (input: { runId: string; usages: unknown }) => {
      void input;
      return { recorded: 0 };
    },
    recordRunRuleUsage: async (input: { runId: string; matrixDigest: string; rules: unknown[] }) => {
      received.push({ runId: input.runId, matrixDigest: input.matrixDigest, rules: input.rules });
      return { recorded: input.rules.length, rules: input.rules.length };
    },
  } as unknown as KnowledgeAccess;
  const service = new PlatformControlService(join(root, 'control.sqlite'), {
    kind: 'idle',
    async dispatch(input: { launchId?: string }) {
      return { launchId: input.launchId ?? 'launch-idle', fencingToken: 1, process: { pid: process.pid, identity: 'test', mode: 'in-process' as const } };
    },
    async cancel() {
      return true;
    },
  }, undefined, { requireArtifacts: false });
  service.setKnowledgeAccess(fakeAccess);
  // 无 knowledgePluginId 的合成应用：不需要知识绑定即可建成 Run（对账只要求 Run 存在）。
  service.registerApp(draft('rule-usage-app'), operator);
  service.setDefaultRelease('rule-usage-app', '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork({ projectId: 'SYN-RU-001', appId: 'rule-usage-app', appVersion: '1.0.0', title: 'rule usage fixture' }, operator);
  const run = service.createWorkRun(work.workId, {}, operator);
  return {
    service,
    runId: run.runId,
    received,
    cleanup: () => {
      service.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('KT-3：recordRunRuleUsage 封闭形状入 usage outbox 并审计 RUN_RULE_USAGE_QUEUED', () => {
  const fx = fixture();
  try {
    const payload = syntheticPayload();
    payload.runId = fx.runId;
    const receipt = fx.service.recordRunRuleUsage(payload);
    assert.equal(receipt.queued, true, '通道在 → 入队返回 queued:true');
    assert.equal(receipt.rules, 2);
    assert.equal(receipt.recorded, 3, 'recorded 按引用条数计（2 + 1）');
    // outbox 里有一条 kind:'rules' 消息，payload 携带矩阵与规则。
    const counts = probe(fx.service).store.knowledgeUsageCounts();
    assert.equal(counts.PENDING, 1, '消息在 usage outbox 等待重放');
    // 审计：RUN_RULE_USAGE_QUEUED 挂到 runId，details 记摘要与规则/引用计数。
    const audit = probe(fx.service).store.auditRowsForTarget(fx.runId);
    const queued = audit.filter((entry) => entry.action === 'RUN_RULE_USAGE_QUEUED');
    assert.equal(queued.length, 1, '恰好一条 RUN_RULE_USAGE_QUEUED 审计');
    const details = queued[0]!.details as { matrixDigest: string; rules: number; knowledgeRefs: number };
    assert.equal(details.matrixDigest, payload.matrixDigest);
    assert.equal(details.rules, 2);
    assert.equal(details.knowledgeRefs, 3);
  } finally {
    fx.cleanup();
  }
});

test('KT-3：replayKnowledgeUsage 按 kind:rules 分流调到 access.recordRunRuleUsage（DONE 不再重放）', async () => {
  const fx = fixture();
  try {
    const payload = syntheticPayload();
    payload.runId = fx.runId;
    fx.service.recordRunRuleUsage(payload);
    assert.equal(fx.received.length, 0, '入队不等于投递：重放前桩未收到');
    const replay = await fx.service.replayKnowledgeUsage();
    assert.equal(replay.claimed, 1);
    assert.equal(replay.done, 1);
    assert.equal(replay.retried, 0);
    assert.equal(fx.received.length, 1, '重放后桩收到一次规则级采用账');
    assert.equal(fx.received[0]!.runId, fx.runId);
    assert.equal(fx.received[0]!.matrixDigest, payload.matrixDigest);
    assert.deepEqual(fx.received[0]!.rules, payload.rules);
    // 终态消息不再重放：二次重放零认领。
    const again = await fx.service.replayKnowledgeUsage();
    assert.equal(again.claimed, 0);
    assert.equal(fx.received.length, 1);
    // runRuleUsageReport 经只读面读回（通道提供 runRuleUsage 时；本桩未提供 → undefined 但 Run 校验先过）。
    assert.equal(await fx.service.runRuleUsageReport(fx.runId), undefined);
  } finally {
    fx.cleanup();
  }
});

test('KT-3：Run 不存在即 RUN_NOT_FOUND 拒绝，不入队、不审计', () => {
  const fx = fixture();
  try {
    const payload = syntheticPayload();
    payload.runId = 'run-never-created';
    assert.throws(
      () => fx.service.recordRunRuleUsage(payload),
      (error: unknown) => error instanceof PlatformError && error.code === 'RUN_NOT_FOUND',
      '事实必须挂到既有 Run：幽灵 runId 拒绝',
    );
    assert.deepEqual(probe(fx.service).store.knowledgeUsageCounts(), {}, '拒绝零入队');
    assert.deepEqual(
      probe(fx.service).store.auditList(0, 200).items.filter((entry) => entry.action === 'RUN_RULE_USAGE_QUEUED'),
      [],
      '拒绝零审计',
    );
    // 形状违例同样拒绝：matrixDigest 非 hex64。
    const bad = syntheticPayload();
    bad.runId = fx.runId;
    bad.matrixDigest = 'not-hex';
    assert.throws(
      () => fx.service.recordRunRuleUsage(bad),
      (error: unknown) => error instanceof Error && error.message === 'KNOWLEDGE_RUN_RULE_USAGE_INVALID',
    );
    assert.deepEqual(probe(fx.service).store.knowledgeUsageCounts(), {});
  } finally {
    fx.cleanup();
  }
});
