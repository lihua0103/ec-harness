/** KT-3：dm-dvp 侧规则 IR 对账链测试。全部合成数据（假 knowledgeId、假 sha256）。
 *  覆盖：快照内引用通过（retrieved/used 真、validated 恒 false）、越快照拒绝、摘要不符拒绝、
 *  缺证据/缺产物 gaps、撤回修订标注、矩阵摘要稳定、工具级 telemetry（QUEUED/UNAVAILABLE/上报抛错）。
 *  另：把一条完整合成 Run 的对账矩阵结果落盘为 fixture（reconciliation-sample.json），
 *  并断言该文件存在且 digest 与 buildReconciliationMatrix 复算一致（G3 闸凭此文件判定）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.ts';
import {
  buildReconciliationMatrix,
  type ReconciliationMatrix,
  type SnapshotEntry,
} from '../src/reconciliation.js';

const hex = (seed: string): string => {
  // 确定性合成 64 位十六进制"摘要"：只用于 fixture，不是任何真实内容摘要。
  let out = '';
  let x = 0;
  for (const char of seed) x = (x * 31 + char.charCodeAt(0)) >>> 0;
  while (out.length < 64) {
    x = (x * 1103515245 + 12345) >>> 0;
    out += x.toString(16).padStart(8, '0');
  }
  return out.slice(0, 64);
};

const K1 = 'dm-dvp.visits.evidence';
const K2 = 'dm-dvp.firewhen.dialect';
const K3 = 'dm-dvp.template.columns';
const D1 = hex(`${K1}:v1`);
const D2 = hex(`${K2}:v1`);
const D3 = hex(`${K3}:v2`);
const D1_NEXT = hex(`${K1}:v2`);

/** 合成 Run 快照：K1@1、K2@1、K3@2（注意 K1 的 v2 不在快照——供撤回修订标注用例引用）。 */
const SNAPSHOT: SnapshotEntry[] = [
  { knowledgeId: K1, revision: 1, contentDigest: D1 },
  { knowledgeId: K2, revision: 1, contentDigest: D2 },
  { knowledgeId: K3, revision: 2, contentDigest: D3 },
];

interface Tool {
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
}

/** 工具级桩：clinicalKnowledge.unifiedPluginSearch 返回合成快照；platformControl 桩可选注入。
 *  r10-I5：child 带 get 计数桩——两 sink 只经 scoped.get 解析（生产纪律）；getCalls 供用例证明
 *  通道解析真被走查（否则 sink 恒缺席、⑦b/c/d 只会假过）。 */
function pluginTools(options: { platformControl?: Record<string, unknown>; snapshot?: readonly (SnapshotEntry & { cardMeta?: { scenarioFamily: string } })[] } = {}): { tools: Map<string, Tool>; getCalls: string[] } {
  const tools = new Map<string, Tool>();
  const getCalls: string[] = [];
  const child = {
    effect: () => {},
    get: (name: string) => {
      getCalls.push(name);
      return options.platformControl;
    },
  };
  const knowledge = {
    registerContribution: () => () => {},
    registerValidator: () => () => {},
    registerAgentManifest: () => {},
    importSeeds: () => ({}),
    unifiedPluginSearch: (_context: unknown, runId: string, pageOptions: { offset?: number; limit?: number }) => {
      void runId;
      const offset = pageOptions.offset ?? 0;
      const limit = pageOptions.limit ?? 100;
      const snapshot = options.snapshot ?? SNAPSHOT;
      const items = snapshot.slice(offset, offset + limit).map((entry) => ({ ...entry, state: 'ACTIVE' }));
      const next = offset + limit < snapshot.length ? offset + limit : null;
      return { items, total: snapshot.length, offset, nextOffset: next, evidence: { snapshot: { digest: hex('snapshot'), total: snapshot.length } } };
    },
  };
  const ctx = {
    clinicalKnowledge: knowledge,
    effect: () => {},
    inject: (_deps: unknown, callback: (scoped: unknown) => void) => {
      callback(child);
    },
    skills: { register: () => {} },
    tools: {
      register: (tool: Tool & { name: string }) => {
        tools.set(tool.name, tool);
      },
    },
  };
  apply(ctx as unknown as Context);
  return { tools, getCalls };
}

const exec = { signal: new AbortController().signal };

test('日期窗编制只采用当前 Run 内适用的已发布方法', async () => {
  const card = { knowledgeId: 'dm-dvp.datewindow.anchor-unit-boundary', revision: 1, contentDigest: hex('window') };
  const args = {
    runId: 'run-synth-1', scenarioFamily: 'date-window',
    availableArtifactsJson: '["PROTOCOL"]',
    evidenceJson: JSON.stringify({ artifacts: [], forms: [], dateWindows: [
      { windowId: 'W1', anchorVisit: 'V1', from: -2, to: 2, unit: 'day', includeEndpoints: true },
    ] }),
  };
  const invoke = async (scenarioFamily?: string, extra = {}) => {
    const snapshot = scenarioFamily ? [{ ...card, cardMeta: { scenarioFamily } }] : [];
    const result = await pluginTools({ snapshot }).tools.get('dm_dvp_materialize_card')!.execute({ ...args, ...extra }, exec);
    return result as {
      code?: string;
      rules: { knowledgeRef?: SnapshotEntry; logic: string }[];
      pending: { reason: string }[];
    };
  };
  // Phase 0（KNOWLEDGE-UPGRADE-PLAN-20261221 ⑥）：默认按场景强制知识引用——无引用物化被拒，
  // 不静默放行；旧可选行为经部署 flag DVP_KNOWLEDGE_REF_ENFORCEMENT=off 显式关闭后保留（兼容路径）。
  assert.equal((await invoke()).code, 'KNOWLEDGE_REF_REQUIRED');
  process.env.DVP_KNOWLEDGE_REF_ENFORCEMENT = 'off';
  let direct;
  try {
    direct = await invoke();
  } finally {
    delete process.env.DVP_KNOWLEDGE_REF_ENFORCEMENT;
  }
  assert.equal(direct.rules.length, 1);
  assert.equal(direct.rules[0].knowledgeRef, undefined);

  const citation = { knowledgeRefJson: JSON.stringify(card) };
  const receipt = await invoke('date-window', citation);
  assert.deepEqual(receipt.rules.map(({ knowledgeRef }) => knowledgeRef), [card]);
  assert.match(receipt.rules[0].logic, /-2\.\.2 day inclusive/);
  assert.equal((await invoke('visit-applicability', citation)).code, 'KNOWLEDGE_REF_SCENARIO_MISMATCH');

  const conflicted = await invoke('date-window', { ...citation, conflictsJson: '["synthetic-conflict"]' });
  assert.deepEqual(conflicted.rules, []);
  assert.equal(conflicted.pending[0].reason, 'knowledge_conflict_unresolved');
});

test('① 快照内引用通过：retrieved/used 真、validated 恒 false（工具成功不等于已验证）', () => {
  const matrix = buildReconciliationMatrix({
    runId: 'run-synth-1',
    snapshot: SNAPSHOT,
    claims: {
      rules: [{
        ruleId: 'EC-001',
        knowledgeRefs: [
          { knowledgeId: K1, revision: 1, contentDigest: D1 },
          { knowledgeId: K2, revision: 1, contentDigest: D2 },
        ],
        evidenceRefs: [{ slot: 'ALS#Form.VISITS#row:12', contentDigest: hex('evidence:1') }],
        artifactRef: { sha256: hex('artifact:dvp.xlsx'), page: 'Edit Checks', rowKey: 'EC-001' },
      }],
    },
  });
  assert.equal(matrix.rules.length, 1);
  assert.equal(matrix.gaps.length, 0);
  for (const ref of matrix.rules[0]!.knowledgeRefs) {
    assert.equal(ref.retrieved, true, '快照内出现的引用 retrieved 为真');
    assert.equal(ref.considered, true, 'FR-011 considered：命中且被判定记录（对账链）显式引用');
    assert.equal(ref.used, true, 'revision+摘要命中的引用 used 为真');
    assert.equal(ref.validated, false, 'validated 恒为 false：只有验证回执/独立评分能改变它');
  }
  assert.equal(matrix.rules[0]!.annotation, null);
});

test('② 越快照拒绝：knowledgeId 完全不在快照 → KNOWLEDGE_REF_NOT_IN_SNAPSHOT', () => {
  assert.throws(
    () => buildReconciliationMatrix({
      runId: 'run-synth-1',
      snapshot: SNAPSHOT,
      claims: { rules: [{ ruleId: 'EC-404', knowledgeRefs: [{ knowledgeId: 'dm-dvp.not.in.snapshot', revision: 1, contentDigest: hex('ghost') }], evidenceRefs: [{ slot: 's', contentDigest: hex('e') }], artifactRef: null }] },
    }),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'KNOWLEDGE_REF_NOT_IN_SNAPSHOT',
  );
});

test('③ 摘要不符拒绝：同 (id, revision) 携带不同 contentDigest → KNOWLEDGE_REF_DIGEST_MISMATCH', () => {
  assert.throws(
    () => buildReconciliationMatrix({
      runId: 'run-synth-1',
      snapshot: SNAPSHOT,
      claims: { rules: [{ ruleId: 'EC-001', knowledgeRefs: [{ knowledgeId: K1, revision: 1, contentDigest: D1_NEXT }], evidenceRefs: [{ slot: 's', contentDigest: hex('e') }], artifactRef: null }] },
    }),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'KNOWLEDGE_REF_DIGEST_MISMATCH',
  );
});

test('④ 缺知识/缺证据/缺产物 gaps 逐条列出', () => {
  const matrix = buildReconciliationMatrix({
    runId: 'run-synth-1',
    snapshot: SNAPSHOT,
    claims: { rules: [
      // EC-NOK：有知识引用，缺证据 + 缺产物 → 两条 gap。
      { ruleId: 'EC-NOK', knowledgeRefs: [{ knowledgeId: K2, revision: 1, contentDigest: D2 }], evidenceRefs: [], artifactRef: null },
      // EC-NOK2：零知识引用 → MISSING_KNOWLEDGE。
      { ruleId: 'EC-NOK2', knowledgeRefs: [], evidenceRefs: [{ slot: 's', contentDigest: hex('e') }], artifactRef: { sha256: hex('a'), page: 'p', rowKey: 'r' } },
    ] },
  });
  assert.deepEqual(matrix.gaps, [
    { ruleId: 'EC-NOK', code: 'MISSING_EVIDENCE' },
    { ruleId: 'EC-NOK', code: 'MISSING_ARTIFACT' },
    { ruleId: 'EC-NOK2', code: 'MISSING_KNOWLEDGE' },
  ]);
});

test('⑤ 撤回修订标注：id 在快照、被引 revision 不在 → annotation 且不拒绝，事实标签如实为假', () => {
  const matrix = buildReconciliationMatrix({
    runId: 'run-synth-1',
    snapshot: SNAPSHOT,
    claims: { rules: [{ ruleId: 'EC-OLD', knowledgeRefs: [{ knowledgeId: K1, revision: 2, contentDigest: D1_NEXT }], evidenceRefs: [{ slot: 's', contentDigest: hex('e') }], artifactRef: { sha256: hex('a'), page: 'p', rowKey: 'r' } }] },
  });
  assert.equal(matrix.gaps.length, 0, '撤回修订不产生 gap，也不拒绝');
  assert.match(matrix.rules[0]!.annotation ?? '', /可能已撤回或更版/);
  const ref = matrix.rules[0]!.knowledgeRefs[0]!;
  assert.equal(ref.retrieved, false, '被引修订不在快照：retrieved 如实为假');
  assert.equal(ref.considered, false, '未命中快照不构成 considered（"命中"前提不成立）');
  assert.equal(ref.used, false, '未命中 revision+摘要：used 如实为假');
  assert.equal(ref.validated, false);
});

test('⑥ 矩阵摘要稳定：输入顺序打乱（含引用乱序与重复声明折叠）digest 不变', () => {
  const claimsA = {
    rules: [
      { ruleId: 'EC-001', knowledgeRefs: [{ knowledgeId: K1, revision: 1, contentDigest: D1 }, { knowledgeId: K2, revision: 1, contentDigest: D2 }], evidenceRefs: [{ slot: 'b-slot', contentDigest: hex('e2') }, { slot: 'a-slot', contentDigest: hex('e1') }], artifactRef: { sha256: hex('a'), page: 'p', rowKey: 'r' } },
      { ruleId: 'EC-002', knowledgeRefs: [{ knowledgeId: K3, revision: 2, contentDigest: D3 }], evidenceRefs: [{ slot: 's', contentDigest: hex('e') }], artifactRef: null },
    ],
  };
  const claimsB = {
    rules: [
      { ruleId: 'EC-002', knowledgeRefs: [{ knowledgeId: K3, revision: 2, contentDigest: D3 }], evidenceRefs: [{ slot: 's', contentDigest: hex('e') }], artifactRef: null },
      { ruleId: 'EC-001', knowledgeRefs: [{ knowledgeId: K2, revision: 1, contentDigest: D2 }, { knowledgeId: K1, revision: 1, contentDigest: D1 }, { knowledgeId: K1, revision: 1, contentDigest: D1 }], evidenceRefs: [{ slot: 'a-slot', contentDigest: hex('e1') }, { slot: 'b-slot', contentDigest: hex('e2') }], artifactRef: { sha256: hex('a'), page: 'p', rowKey: 'r' } },
    ],
  };
  const matrixA = buildReconciliationMatrix({ runId: 'run-synth-1', snapshot: SNAPSHOT, claims: claimsA });
  const matrixB = buildReconciliationMatrix({ runId: 'run-synth-1', snapshot: [...SNAPSHOT].reverse(), claims: claimsB });
  assert.equal(matrixA.matrixDigest, matrixB.matrixDigest, '乱序输入得到同一 digest');
  assert.match(matrixA.matrixDigest, /^[a-f0-9]{64}$/);
});

test('封闭合同：未知键拒绝、非 hex64 摘要拒绝', () => {
  assert.throws(
    () => buildReconciliationMatrix({
      runId: 'run-synth-1', snapshot: SNAPSHOT,
      claims: { rules: [{ ruleId: 'EC-001', knowledgeRefs: [], evidenceRefs: [], artifactRef: null, extraKey: 1 }] },
    }),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'RECONCILE_INPUT_INVALID',
  );
  assert.throws(
    () => buildReconciliationMatrix({
      runId: 'run-synth-1', snapshot: SNAPSHOT,
      claims: { rules: [{ ruleId: 'EC-001', knowledgeRefs: [{ knowledgeId: K1, revision: 1, contentDigest: 'nothex' }], evidenceRefs: [], artifactRef: null }] },
    }),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'RECONCILE_INPUT_INVALID',
  );
});

/** 完整合成 Run 的对账矩阵 fixture：三规则覆盖"完整引用 / 撤回修订标注 / 缺证缺口"三种形态。
 *  全部合成（假 knowledgeId、假 sha256）；G3 闸凭此文件判定，测试断言存在且 digest 可复算。 */
const FIXTURE_PATH = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'reconciliation-sample.json');

function syntheticRunFixture(): { runId: string; snapshot: SnapshotEntry[]; claims: unknown; matrix: ReconciliationMatrix } {
  const runId = 'run-synth-2026-12-03';
  const snapshot = SNAPSHOT;
  const claims = {
    rules: [
      {
        ruleId: 'EC-VISIT-001',
        knowledgeRefs: [
          { knowledgeId: K1, revision: 1, contentDigest: D1 },
          { knowledgeId: K2, revision: 1, contentDigest: D2 },
        ],
        evidenceRefs: [
          { slot: 'ALS#Form.VISITS#row:12', contentDigest: hex('evidence:visits:12') },
          { slot: 'PROTOCOL#section:4.1', contentDigest: hex('evidence:protocol:4.1') },
        ],
        artifactRef: { sha256: hex('artifact:dvp-draft.xlsx'), page: 'Edit Checks', rowKey: 'EC-VISIT-001' },
      },
      {
        ruleId: 'EC-VISIT-002',
        knowledgeRefs: [{ knowledgeId: K1, revision: 2, contentDigest: D1_NEXT }],
        evidenceRefs: [{ slot: 'ALS#Form.VISITS#row:13', contentDigest: hex('evidence:visits:13') }],
        artifactRef: { sha256: hex('artifact:dvp-draft.xlsx'), page: 'Edit Checks', rowKey: 'EC-VISIT-002' },
      },
      {
        ruleId: 'EC-FIELD-003',
        knowledgeRefs: [{ knowledgeId: K3, revision: 2, contentDigest: D3 }],
        evidenceRefs: [],
        artifactRef: null,
      },
    ],
  };
  const matrix = buildReconciliationMatrix({ runId, snapshot, claims });
  return { runId, snapshot, claims, matrix };
}

test('⑦a fixture 落盘且 digest 与 buildReconciliationMatrix 复算一致', () => {
  const fixture = syntheticRunFixture();
  mkdirSync(dirname(FIXTURE_PATH), { recursive: true });
  writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
  assert.equal(existsSync(FIXTURE_PATH), true, 'fixture 文件必须存在');
  const persisted = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as typeof fixture;
  const recomputed = buildReconciliationMatrix({ runId: persisted.runId, snapshot: persisted.snapshot, claims: persisted.claims });
  assert.equal(recomputed.matrixDigest, persisted.matrix.matrixDigest, 'fixture 摘要与复算一致');
  assert.deepEqual(recomputed, persisted.matrix, '复算矩阵与 fixture 逐字段一致');
  // 三种形态齐备：完整引用 / 撤回修订标注 / 缺证缺口。
  assert.equal(persisted.matrix.rules.length, 3);
  const annotated = persisted.matrix.rules.find((rule) => rule.ruleId === 'EC-VISIT-002');
  assert.ok(annotated?.annotation, '撤回修订规则带 annotation');
  assert.ok(persisted.matrix.gaps.some((gap) => gap.ruleId === 'EC-FIELD-003'));
  for (const rule of persisted.matrix.rules) {
    for (const ref of rule.knowledgeRefs) assert.equal(ref.validated, false, 'validated 恒为 false');
  }
});

test('⑦b 工具级：platformControl 桩在 → telemetry QUEUED 且桩收到封闭形状 {runId, matrixDigest, rules}', async () => {
  const received: Array<Record<string, unknown>> = [];
  const { tools, getCalls } = pluginTools({
    platformControl: {
      recordRunRuleUsage: (input: Record<string, unknown>) => {
        received.push(input);
        return { queued: true, recorded: 2, rules: 1 };
      },
    },
  });
  const reconcile = tools.get('dm_dvp_reconcile');
  assert.ok(reconcile, 'dm_dvp_reconcile 已注册');
  const result = (await reconcile.execute({
    runId: 'run-synth-1',
    claimsJson: JSON.stringify({ rules: [{ ruleId: 'EC-001', knowledgeRefs: [{ knowledgeId: K1, revision: 1, contentDigest: D1 }], evidenceRefs: [{ slot: 's', contentDigest: hex('e') }], artifactRef: null }] }),
  }, exec)) as Record<string, unknown>;
  assert.equal(result.ok, true);
  assert.equal(result.telemetry, 'QUEUED');
  assert.ok(getCalls.includes('platformControl'), '规则账通道真经 scoped.get 走查（get 桩被实调）');
  assert.equal(received.length, 1);
  assert.equal(received[0]!.runId, 'run-synth-1');
  assert.match(received[0]!.matrixDigest as string, /^[a-f0-9]{64}$/);
  assert.equal((received[0]!.matrixDigest as string), result.matrixDigest);
  const rules = received[0]!.rules as Array<Record<string, unknown>>;
  assert.equal(rules.length, 1);
  assert.deepEqual(Object.keys(rules[0]!).sort(), ['artifactRef', 'knowledgeRefs', 'ruleId'], '上报形状封闭：不带事实标签/annotation');
  assert.deepEqual(Object.keys((rules[0]!.knowledgeRefs as Array<Record<string, unknown>>)[0]!).sort(), ['contentDigest', 'knowledgeId', 'revision'], '引用三元组只含标识与摘要');
});

test('⑦c 工具级：控制面缺席/缺方法/queued:false → telemetry UNAVAILABLE 且矩阵照常返回', async () => {
  const claims = { rules: [{ ruleId: 'EC-001', knowledgeRefs: [{ knowledgeId: K2, revision: 1, contentDigest: D2 }], evidenceRefs: [{ slot: 's', contentDigest: hex('e') }], artifactRef: null }] };
  // r10-I5：get 计数桩证明缺席判定真经 scoped.get 走查；queued:false 是控制面如实未入队，不得当成功。
  const declinedCalls: Array<Record<string, unknown>> = [];
  const absent = pluginTools();
  const methodless = pluginTools({ platformControl: {} });
  const declined = pluginTools({
    platformControl: {
      recordRunRuleUsage: (input: Record<string, unknown>) => {
        declinedCalls.push(input);
        return { queued: false, recorded: 0, rules: 1 };
      },
    },
  });
  const execute = async (stub: { tools: Map<string, Tool> }) =>
    (await stub.tools.get('dm_dvp_reconcile')!.execute({ runId: 'run-synth-1', claimsJson: JSON.stringify(claims) }, exec)) as Record<string, unknown>;
  const result = await execute(absent);
  const noMethod = await execute(methodless);
  const queuedFalse = await execute(declined);
  assert.equal(result.telemetry, 'UNAVAILABLE');
  assert.equal(noMethod.telemetry, 'UNAVAILABLE', '控制面在场但缺 recordRunRuleUsage 方法时同样如实报 UNAVAILABLE');
  assert.equal(queuedFalse.telemetry, 'UNAVAILABLE', 'queued:false 不得当成功');
  assert.ok(absent.getCalls.includes('platformControl'), '缺席判定真经 scoped.get 走查（get 桩被实调）');
  assert.equal(declinedCalls.length, 1, 'queued:false 路径真实调用过上报方法');
  assert.equal(result.ok, true);
  assert.match(result.matrixDigest as string, /^[a-f0-9]{64}$/);
  assert.equal((result.rules as unknown[]).length, 1, '矩阵结果不因通道缺席而缺失');
});

test('⑦d 工具级：上报抛错 → telemetry UNAVAILABLE，不抛、矩阵照常返回', async () => {
  const attempts: Array<Record<string, unknown>> = [];
  const { tools, getCalls } = pluginTools({
    platformControl: {
      recordRunRuleUsage: (input: Record<string, unknown>) => {
        attempts.push(input);
        throw new Error('SYNTHETIC_SINK_FAILURE');
      },
    },
  });
  const reconcile = tools.get('dm_dvp_reconcile')!;
  const result = (await reconcile.execute({
    runId: 'run-synth-1',
    claimsJson: JSON.stringify({ rules: [{ ruleId: 'EC-001', knowledgeRefs: [{ knowledgeId: K1, revision: 1, contentDigest: D1 }], evidenceRefs: [{ slot: 's', contentDigest: hex('e') }], artifactRef: null }] }),
  }, exec)) as Record<string, unknown>;
  assert.equal(result.ok, true, '留证不是门禁：上报失败不改变工具结果');
  assert.equal(result.telemetry, 'UNAVAILABLE');
  assert.ok(getCalls.includes('platformControl'), '通道解析真经 scoped.get 走查（get 桩被实调）');
  assert.equal(attempts.length, 1, '抛错路径真实调用过上报方法');
  assert.match(result.matrixDigest as string, /^[a-f0-9]{64}$/);
});

test('⑦e 工具级：快照绑定缺失/越快照引用按合同包装成结构化回执', async () => {
  const tools = new Map<string, Tool>();
  const ctx = {
    clinicalKnowledge: {
      registerContribution: () => () => {},
      registerValidator: () => () => {},
      registerAgentManifest: () => {},
      importSeeds: () => ({}),
      unifiedPluginSearch: () => {
        throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
      },
    },
    effect: () => {},
    inject: () => {},
    skills: { register: () => {} },
    tools: { register: (tool: Tool & { name: string }) => { tools.set(tool.name, tool); } },
  };
  apply(ctx as unknown as Context);
  const reconcile = tools.get('dm_dvp_reconcile')!;
  const receipt = (await reconcile.execute({ runId: 'run-synth-1', claimsJson: '{"rules":[]}' }, exec)) as Record<string, unknown>;
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, 'KNOWLEDGE_RUN_BINDING_UNAVAILABLE');

  // 越快照引用：工具回执 {ok:false, code, detail}。
  const bound = pluginTools().tools.get('dm_dvp_reconcile')!;
  const rejected = (await bound.execute({
    runId: 'run-synth-1',
    claimsJson: JSON.stringify({ rules: [{ ruleId: 'EC-404', knowledgeRefs: [{ knowledgeId: 'dm-dvp.ghost', revision: 1, contentDigest: hex('g') }], evidenceRefs: [], artifactRef: null }] }),
  }, exec)) as Record<string, unknown>;
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'KNOWLEDGE_REF_NOT_IN_SNAPSHOT');
});
