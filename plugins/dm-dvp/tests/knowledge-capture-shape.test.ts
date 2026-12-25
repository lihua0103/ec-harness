/** A5 回归（chat 通道知识 capture 死锁）：工具 schema 与卫生体检必须接受同一组键。
 *  历史缺陷：schema 只列 8 键、skill 文本却称 sourceCaseId/projectId 必填，而 safeCaptureInput
 *  把多出的 sourceCaseId/projectId 当未知键拒为 KNOWLEDGE_SAFE_SHAPE_INVALID——正反双向都走不通。
 *  本测试锁定：完整载荷通过形状门（到达服务层）、未知键仍被拒、sourceCaseId/projectId 必填。
 *  缺陷 g：沉淀必带差异集 manifest（缺失/空差异/attribution 不合拒绝）。
 *  缺陷 b：LEARNING_CASE_NOT_FOUND 富化（UUID 提示，不得枚举或回显）。
 *  全部合成夹具：captureSafeAbstract 用桩记录入参，不触真实数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

// P-01/CR-01：工具层 directory 白名单在本文件进程内启用，放行测试 tmpdir 工作区与进程 cwd。
process.env.DM_WORKSPACE_ROOTS = [process.cwd(), tmpdir()].join(delimiter);
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.ts';
import { setRoleReasoningValidatorForTests } from '../src/knowledge-reasoning-bridge.js';

// 平台知识包构建产物尚未含 validateRoleReasoning 导出时，用同签名本地桩隔离校验算法。
setRoleReasoningValidatorForTests(() => ({ ok: true, issues: [] }));

interface Tool {
  execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>;
}

const exec = { signal: new AbortController().signal };

/** 合成基线：平台模板注册表登记的已交付母本 sha（capture 以它为准验基线）。 */
const SYNTH_BASELINE_SHA = 'a'.repeat(64);
const GENERATED_BYTES = Buffer.from('synthetic generated workbook bytes');
const SYNTH_GENERATED_SHA = createHash('sha256').update(GENERATED_BYTES).digest('hex');

/** 合成差异集 manifest（缺陷 g 合同）：attribution 合计必须等于 pages.differing 合计；
 *  基线 sha 必须等于注册表母本，产物必须真实落盘。 */
const VALID_DIFF = {
  schemaVersion: 1,
  kind: 'dvp-round-diff',
  roundId: 'R2-synth',
  runId: 'run-synth-1',
  baseline: { path: 'diff/baseline.xlsx', sha256: SYNTH_BASELINE_SHA },
  generated: { path: 'diff/generated.bin', sha256: SYNTH_GENERATED_SHA },
  pages: [{ page: 'EditChecks', baselineRows: 198, generatedRows: 197, matched: 196, differing: 1 }],
  attribution: { t1: 0, t2: 1, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0 },
};

/** 带差异集夹具的工作区：manifest 与产物都落在 directory 内。 */
function diffWorkspace(over: Record<string, unknown> = {}): { dir: string; relPath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'dvp-capture-'));
  mkdirSync(join(dir, 'diff'), { recursive: true });
  writeFileSync(join(dir, 'diff', 'generated.bin'), GENERATED_BYTES);
  writeFileSync(join(dir, 'diff', 'baseline.xlsx'), 'synthetic delivered baseline placeholder');
  const relPath = 'diff/round-diff.json';
  writeFileSync(join(dir, 'diff', 'round-diff.json'), JSON.stringify({ ...VALID_DIFF, ...over }));
  return { dir, relPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 只实现 apply 用到的注册面；captureSafeAbstract 用桩记录入参并回哨兵值，隔离形状门与服务层。 */
function pluginTools(over: Record<string, unknown> = {}): { tools: Map<string, Tool>; captured: Array<{ context: unknown; input: unknown }> } {
  const tools = new Map<string, Tool>();
  const captured: Array<{ context: unknown; input: unknown }> = [];
  const ctx = {
    clinicalKnowledge: {
      registerContribution: () => () => {},
      registerValidator: () => () => {},
      registerAgentManifest: () => {},
      importSeeds: () => ({}),
      captureSafeAbstract: (context: unknown, input: unknown) => {
        captured.push({ context, input });
        return { status: 'CANDIDATE', knowledgeId: 'k-1', revision: 1 };
      },
      templateBySha: (input: { pluginId: string; sha256: string; includeAsset?: boolean }) => ({
        template: input.sha256 === SYNTH_BASELINE_SHA
          ? {
            pluginId: input.pluginId,
            version: 1,
            sha256: input.sha256,
            assetBase64: Buffer.from('synthetic delivered template bytes').toString('base64'),
          }
          : null,
      }),
      ...over,
    },
    effect: () => {},
    inject: () => {},
    skills: { register: () => {} },
    tools: {
      register: (tool: Tool & { name: string }) => {
        tools.set(tool.name, tool);
      },
    },
  };
  apply(ctx as unknown as Context);
  return { tools, captured };
}

/** 完整合法载荷：安全六字段 + idempotencyKey + sourceCaseId + projectId + 差异集引用（schema 全 required）。 */
const VALID = {
  sourceCaseId: 'case-1',
  projectId: 'proj-1',
  schemaVersion: 1,
  idempotencyKey: '11111111-1111-4111-8111-111111111111',
  applicability: ['通用判据'],
  method: '若目标字段在源规则中配置为必填且存在缺失值或未来日期判定，则应先核对 ALS 字段属性、表单归属与访视适用范围，再按统一模板列位映射生成检查行，避免因列位错配造成重复规则或漏检。',
  validationStrategy: 'dm-dvp.firewhen.dialect',
  limitations: ['不适用边界'],
  syntheticCases: [{ input: 'a > b', expected: 'fire when a > b' }],
  version: '1.0.0',
  // R6 合约：title/topics 必填，审核面可仅凭标题/主题区分候选。
  title: '字段级必填与未来日期列位映射',
  topics: ['field-level-column-mapping'],
};

test('完整载荷通过形状门并携带 sourceCaseId/projectId 到达服务层（A5 死锁回归 + 缺陷 g 差异集合同）', async () => {
  const { tools, captured } = pluginTools();
  const ws = diffWorkspace();
  try {
    const capture = tools.get('dm_dvp_knowledge_capture');
    assert.ok(capture, 'dm_dvp_knowledge_capture is registered');
    const result = await capture.execute({ ...VALID, directory: ws.dir, diffManifestPath: ws.relPath }, exec);
    // 形状门放行：不是 KNOWLEDGE_SAFE_SHAPE_INVALID，服务层哨兵原样透出。
    assert.notEqual(result.code, 'KNOWLEDGE_SAFE_SHAPE_INVALID');
    assert.equal(result.status, 'CANDIDATE');
    assert.equal(captured.length, 1, 'captureSafeAbstract 应被调用一次');
    assert.equal((captured[0].input as { sourceCaseId: string }).sourceCaseId, 'case-1');
    assert.equal((captured[0].context as { projectId: string }).projectId, 'proj-1');
    // 缺陷 g 回执：差异集证据随回执透出（roundId/runId/差异合计/attribution）。
    const evidence = result.diffEvidence as { roundId: string; runId: string; differingTotal: number; attribution: Record<string, number> };
    assert.equal(evidence.roundId, 'R2-synth');
    assert.equal(evidence.differingTotal, 1);
    assert.equal(evidence.attribution.t2, 1);
  } finally {
    ws.cleanup();
  }
});

test('未知键仍被拒为 KNOWLEDGE_SAFE_SHAPE_INVALID，且不触达服务层', async () => {
  const ws = diffWorkspace();
  try {
    const { tools, captured } = pluginTools();
    const capture = tools.get('dm_dvp_knowledge_capture');
    assert.ok(capture);
    const result = await capture.execute({ ...VALID, directory: ws.dir, diffManifestPath: ws.relPath, unexpectedKey: 'x' }, exec);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'KNOWLEDGE_SAFE_SHAPE_INVALID');
    assert.equal(captured.length, 0, '形状门拒绝时不得调用 captureSafeAbstract');
  } finally {
    ws.cleanup();
  }
});

test('缺陷 g：沉淀必带差异集 manifest——缺失/形状不符/空差异/attribution 不合逐一拒绝且不触达服务层', async () => {
  const { tools, captured } = pluginTools();
  const capture = tools.get('dm_dvp_knowledge_capture');
  assert.ok(capture);
  // ① manifest 缺失。
  const missing = await capture.execute({ ...VALID, directory: diffWorkspace().dir, diffManifestPath: 'diff/absent.json' }, exec);
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'DIFF_MANIFEST_NOT_FOUND');
  assert.equal(captured.length, 0);
  // ② 零差异：显式拒绝（无差异无可沉淀；0 差异须先走过程审计排除抄袭）。
  const emptyWs = diffWorkspace({
    pages: [{ page: 'EditChecks', baselineRows: 198, generatedRows: 198, matched: 198, differing: 0 }],
    attribution: { t1: 0, t2: 0, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0 },
  });
  const empty = await capture.execute({ ...VALID, directory: emptyWs.dir, diffManifestPath: emptyWs.relPath }, exec);
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'CAPTURE_EMPTY_DIFF_REFUSED');
  // ③ attribution 合计 ≠ 差异合计：每条差异都要归因。
  const mismatchWs = diffWorkspace({ attribution: { t1: 0, t2: 0, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0 } });
  const mismatch = await capture.execute({ ...VALID, directory: mismatchWs.dir, diffManifestPath: mismatchWs.relPath }, exec);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'DIFF_MANIFEST_INVALID');
  // ④ 未识别键硬拒（封闭形状）。
  const dirtyWs = diffWorkspace({ extra: true });
  const dirty = await capture.execute({ ...VALID, directory: dirtyWs.dir, diffManifestPath: dirtyWs.relPath }, exec);
  assert.equal(dirty.ok, false);
  assert.equal(dirty.code, 'DIFF_MANIFEST_INVALID');
  // ⑤ 基线不是注册表母本（模型自造/拿 ALS 当基线）：拒绝，不允许自证差异。
  const badBaselineWs = diffWorkspace({ baseline: { path: 'diff/baseline.xlsx', sha256: 'c'.repeat(64) } });
  const badBaseline = await capture.execute({ ...VALID, directory: badBaselineWs.dir, diffManifestPath: badBaselineWs.relPath }, exec);
  assert.equal(badBaseline.ok, false);
  assert.equal(badBaseline.code, 'DIFF_BASELINE_NOT_DELIVERED');
  // ⑥ 产物 sha256 与盘上文件不一致：拒绝。
  const badGeneratedWs = diffWorkspace({ generated: { path: 'diff/generated.bin', sha256: 'd'.repeat(64) } });
  const badGenerated = await capture.execute({ ...VALID, directory: badGeneratedWs.dir, diffManifestPath: badGeneratedWs.relPath }, exec);
  assert.equal(badGenerated.ok, false);
  assert.equal(badGenerated.code, 'DIFF_GENERATED_SHA_MISMATCH');
  // ⑦ 产物未落盘：拒绝。
  const missingGeneratedWs = diffWorkspace({ generated: { path: 'diff/absent.bin', sha256: SYNTH_GENERATED_SHA } });
  const missingGenerated = await capture.execute({ ...VALID, directory: missingGeneratedWs.dir, diffManifestPath: missingGeneratedWs.relPath }, exec);
  assert.equal(missingGenerated.ok, false);
  assert.equal(missingGenerated.code, 'DIFF_GENERATED_NOT_FOUND');
  assert.equal(captured.length, 0, '差异集门拒绝时不得触达 captureSafeAbstract');
});

test('sourceCaseId 与 projectId 为必填：缺失时不成功也不触达服务层', async () => {
  const ws = diffWorkspace();
  try {
    const { tools, captured } = pluginTools();
    const capture = tools.get('dm_dvp_knowledge_capture');
    assert.ok(capture);
    for (const missing of ['sourceCaseId', 'projectId'] as const) {
      const args = { ...VALID, directory: ws.dir, diffManifestPath: ws.relPath };
      delete (args as Record<string, unknown>)[missing];
      let result: Record<string, unknown> | undefined;
      let threw = false;
      try {
        result = await capture.execute(args, exec);
      } catch {
        threw = true;
      }
      const succeeded: boolean = !threw && result?.status === 'CANDIDATE';
      assert.equal(succeeded, false, `缺 ${missing} 不得成功`);
      assert.equal(captured.length, 0, `缺 ${missing} 不得触达 captureSafeAbstract`);
    }
  } finally {
    ws.cleanup();
  }
});

// R6 合约：title/topics 必填——缺任一或空值一律形状错，且不触达服务层。
test('title/topics 必填：缺失或空值拒绝为 KNOWLEDGE_SAFE_SHAPE_INVALID', async () => {
  const ws = diffWorkspace();
  try {
    const { tools, captured } = pluginTools();
    const capture = tools.get('dm_dvp_knowledge_capture');
    assert.ok(capture);
    const cases: Array<{ label: string; patch: Record<string, unknown> }> = [
      { label: '缺 title', patch: { title: undefined } },
      { label: '空 title', patch: { title: '   ' } },
      { label: '缺 topics', patch: { topics: undefined } },
      { label: '空 topics', patch: { topics: [] } },
    ];
    for (const c of cases) {
      const args = { ...VALID, directory: ws.dir, diffManifestPath: ws.relPath, ...c.patch };
      let result: Record<string, unknown> | undefined;
      let threw = false;
      try {
        result = await capture.execute(args, exec);
      } catch {
        threw = true;
      }
      assert.ok(
        threw || result?.code === 'KNOWLEDGE_SAFE_SHAPE_INVALID',
        `${c.label} 必须被 schema 或形状门拒绝`,
      );
      assert.equal(captured.length, 0, `${c.label} 不得触达 captureSafeAbstract`);
    }
  } finally {
    ws.cleanup();
  }
});

// P0-P4/AF-2：受控元数据通道——工具层接受 topics/cardMeta 并透传服务层；形状非法不触达服务层。
test('topics/cardMeta 合法形状透传服务层（目录核准与封闭键校验在平台侧裁决）', async () => {
  const ws = diffWorkspace();
  try {
    const { tools, captured } = pluginTools();
    const capture = tools.get('dm_dvp_knowledge_capture');
    assert.ok(capture);
    const cardMeta = {
      scenarioFamily: 'visit-applicability',
      appliesTo: { pageSet: ['EC'], edcFamilies: ['any'] },
      evidenceSlots: [{
        slot: 'visit_list_per_form',
        sourcePriority: ['visit_activation_config', 'als_form_visit_matrix'],
        requiredWhen: 'always',
        onMissing: 'leave_blank_and_flag',
      }],
      triage: [{ page: 'EC', rule: 'one_row_per_check_with_visit_column_filled' }],
      conflictsWith: [],
    };
    const result = await capture.execute({ ...VALID, directory: ws.dir, diffManifestPath: ws.relPath, topics: ['visit-applicability'], cardMeta }, exec);
    assert.notEqual(result.code, 'KNOWLEDGE_SAFE_SHAPE_INVALID');
    assert.equal(captured.length, 1);
    const input = captured[0].input as { topics?: string[]; cardMeta?: unknown };
    assert.deepEqual(input.topics, ['visit-applicability'], 'topics 原样透传（核准在服务层）');
    assert.deepEqual(input.cardMeta, cardMeta, 'cardMeta 原样透传（封闭键校验在服务层）');
  } finally {
    ws.cleanup();
  }
});

test('topics/cardMeta 非法形状一律拒绝且不触达服务层（schema 层抛 ToolArgsError 或形状门结构化拒绝）', async () => {
  const ws = diffWorkspace();
  try {
    const { tools, captured } = pluginTools();
    const capture = tools.get('dm_dvp_knowledge_capture');
    assert.ok(capture);
    for (const bad of [
      { topics: 'visit-applicability' },
      { topics: [] },
      { topics: [42] },
      { cardMeta: 'not-an-object' },
      { cardMeta: ['visit-applicability'] },
    ]) {
      let result: Record<string, unknown> | undefined;
      let threw = false;
      try {
        result = await capture.execute({ ...VALID, directory: ws.dir, diffManifestPath: ws.relPath, ...bad }, exec);
      } catch {
        // 上游 harness 参数校验器在 schema 层拒绝（ToolArgsError），不进 execute——同样是不触达服务层。
        threw = true;
      }
      const rejected = threw || (result?.ok === false && result.code === 'KNOWLEDGE_SAFE_SHAPE_INVALID');
      assert.ok(rejected, `非法形状必须被拒：${JSON.stringify(bad)}`);
    }
    assert.equal(captured.length, 0, '形状拒绝时不得调用 captureSafeAbstract');
  } finally {
    ws.cleanup();
  }
});

// ── 缺陷 b：LEARNING_CASE_NOT_FOUND 富化 ──────────────────────────
test('缺陷 b：个案不可见时提供 UUID 指引，禁止枚举项目和回显提交值', async () => {
  const ws = diffWorkspace();
  try {
    let enumerated = false;
    const { tools } = pluginTools({
      captureSafeAbstract: () => {
        throw new Error('LEARNING_CASE_NOT_FOUND');
      },
      learningCaseProjects: () => {
        enumerated = true;
        return [
          { projectId: 'a5d2c33e-f7b8-4323-a7d9-a2a578f16113', total: 2, pending: 2 },
          { projectId: '0f0f0f0f-1111-4222-8333-444444444444', total: 1, pending: 0 },
        ];
      },
    });
    const capture = tools.get('dm_dvp_knowledge_capture');
    assert.ok(capture);
    // 模型按项目名传 projectId（真实缺陷场景）。
    const result = await capture.execute({ ...VALID, projectId: 'SHC-2020', directory: ws.dir, diffManifestPath: ws.relPath }, exec);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'LEARNING_CASE_NOT_FOUND', '错误码保持原语义（服务端掩蔽合同不变）');
    const detail = String(result.detail);
    assert.ok(detail.includes('UUID'), '提示 projectId 必须是平台 UUID');
    assert.equal(enumerated, false, '错误处理不得调用项目枚举通道');
    assert.match(detail, /PENDING/);
    assert.doesNotMatch(JSON.stringify(result), /a5d2c33e|0f0f0f0f|SHC-2020|共 [0-9]/);
  } finally {
    ws.cleanup();
  }
});

test('缺陷 b：枚举通道缺席或为空时错误仍可读（不掩盖原错误）', async () => {
  const ws = diffWorkspace();
  try {
    // ① 通道缺席（consume 模式旧客户端）：不抛基础设施错，回结构化错误。
    const { tools: bare } = pluginTools({ captureSafeAbstract: () => { throw new Error('LEARNING_CASE_NOT_FOUND'); } });
    const capture = bare.get('dm_dvp_knowledge_capture')!;
    const bareResult = await capture.execute({ ...VALID, directory: ws.dir, diffManifestPath: ws.relPath }, exec);
    assert.equal(bareResult.ok, false);
    assert.equal(bareResult.code, 'LEARNING_CASE_NOT_FOUND');
    assert.ok(String(bareResult.detail).includes('UUID'));
    // ② 枚举为空：提示先供给个案。
    const { tools: none } = pluginTools({
      captureSafeAbstract: () => { throw new Error('LEARNING_CASE_NOT_FOUND'); },
      learningCaseProjects: () => [],
    });
    const noneResult = await none.get('dm_dvp_knowledge_capture')!.execute({ ...VALID, directory: ws.dir, diffManifestPath: ws.relPath }, exec);
    assert.match(String(noneResult.detail), /learning\/cases\/open/);
    assert.deepEqual(noneResult, bareResult, '结果不因后台枚举通道变化');
  } finally {
    ws.cleanup();
  }
});

test('DVP 通用候选拒绝全非 T2 和未分离的混合批次', async () => {
  const { tools, captured } = pluginTools();
  const capture = tools.get('dm_dvp_knowledge_capture')!;
  for (const attribution of [{ t1: 2 }, { t3: 2 }, { pluginDefect: 2 }, { unclassified: 2 }, { templateDrift: 2 }, { t1: 1, t2: 1 }]) {
    const ws = diffWorkspace({ attribution, pages: [{ page: 'EditChecks', baselineRows: 2, generatedRows: 2, matched: 1, differing: 2 }] });
    try {
      const result = await capture.execute({ ...VALID, directory: ws.dir, diffManifestPath: ws.relPath }, exec);
      assert.equal(result.code, 'DIFF_T2_REQUIRED');
      assert.equal(captured.length, 0);
    } finally { ws.cleanup(); }
  }
});
