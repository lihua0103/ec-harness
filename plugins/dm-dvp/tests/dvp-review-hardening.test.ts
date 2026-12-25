/** 独立评审修复回归：基线核验形状、归因目录工作区边界、roundId 路径穿越、
 *  路径判定真实路径与 `..foo`、capture 接受对照工具产出的绝对 generated.path。
 *  夹具全部合成，不读真实项目数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

// P-01/CR-01：工具层 directory 白名单在本文件进程内启用，放行测试 tmpdir 工作区与进程 cwd。
process.env.DM_WORKSPACE_ROOTS = [process.cwd(), tmpdir()].join(delimiter);
import { fileURLToPath } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.ts';
import { compareRound, writeManifestArtifacts } from '../src/compare/index.ts';
import { executeCompareRoundTool, isWithin, canonicalPath } from '../src/compare/tool.ts';
import { setRoleReasoningValidatorForTests } from '../src/knowledge-reasoning-bridge.js';
import { symlinkSync } from 'node:fs';

// P-03：canonicalPath 对不存在的路径必须对最近存在祖先做 realpath 再拼回，
// 否则「工作区内符号链接指向外部目录 + outDir 落在不存在的子路径」可逃逸 isWithin 边界。
test('canonicalPath resolves nonexistent paths through their nearest existing ancestor realpath', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dvp-compare-canonical-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outside = mkdtempSync(join(tmpdir(), 'dvp-compare-canonical-out-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const linkKind = process.platform === 'win32' ? 'junction' : 'dir';
  const link = join(root, 'link');
  try {
    symlinkSync(outside, link, linkKind);
  } catch (error) {
    t.skip(`symlink unavailable: ${error instanceof Error ? error.message : 'UNKNOWN'}`);
    return;
  }
  const escaped = join(link, 'newsub');
  // 修复前：escaped 不存在 → canonicalPath 原样返回字符串路径 → isWithin 误判为界内。
  assert.equal(isWithin(root, escaped), false, 'junction escaping the root must be outside even for nonexistent leaf');
  assert.equal(isWithin(root, canonicalPath(escaped)), false);
  // 界内不存在的普通子路径仍然界内。
  assert.equal(isWithin(root, canonicalPath(join(root, 'plain', 'sub'))), true);
});

// P-02：baselinePath 与 generatedPath/outDir 一样必须落在进程工作目录内。
test('compare tool rejects baselinePath outside the process working directory', (t) => {
  const baseline = mkdtempSync(join(tmpdir(), 'dvp-compare-baseline-'));
  t.after(() => rmSync(baseline, { recursive: true, force: true }));
  const cwd = process.cwd();
  assert.equal(isWithin(cwd, baseline), false, 'precondition: tmpdir is outside the package cwd');
  assert.throws(
    () => executeCompareRoundTool({
      roundId: 'r1', runId: 'run1',
      baselinePath: join(baseline, 'base.xlsx'),
      generatedPath: join(cwd, 'generated.xlsx'),
      outDir: join(cwd, 'out'),
    }),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'COMPARE_PATH_OUTSIDE_WORKSPACE',
    'baselinePath outside cwd must be rejected before any read/write',
  );
});

interface Tool { execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>> }
const exec = { signal: new AbortController().signal };
const TEST_DIR = fileURLToPath(new URL('./', import.meta.url));
const FIXTURES = join(TEST_DIR, 'fixtures', 'compare');
const BASELINE_FIXTURE = join(FIXTURES, 'baseline.xlsx');
const GENERATED_FIXTURE = join(FIXTURES, 'generated.xlsx');

const BASELINE_SHA = 'a'.repeat(64);
const GENERATED_BYTES = Buffer.from('synthetic generated workbook bytes for review hardening');
const GENERATED_SHA = createHash('sha256').update(GENERATED_BYTES).digest('hex');
const VALID_CAPTURE = {
  sourceCaseId: 'case-review-1',
  projectId: 'project-review-1',
  schemaVersion: 1,
  idempotencyKey: '22222222-2222-4222-8222-222222222222',
  applicability: ['适用于存在访视集合与字段属性映射的通用场景'],
  method: '若目标字段在源规则中配置为必填且存在缺失值或未来日期判定，则应先核对 ALS 字段属性、表单归属与访视适用范围，再按统一模板列位映射生成检查行，避免因列位错配造成重复规则或漏检。',
  validationStrategy: 'dm-dvp.firewhen.dialect',
  limitations: ['不适用于无模板列位映射的临时表结构'],
  syntheticCases: [{ input: 'a > b', expected: 'fire when a > b' }],
  version: '1.0.0',
  title: '字段级必填与未来日期列位映射',
  topics: ['field-level-column-mapping'],
};

function templateFor(sha256: string, body = 'synthetic delivered template bytes'): Record<string, unknown> {
  return {
    template: {
      pluginId: 'dm-dvp',
      version: 1,
      sha256,
      assetBase64: Buffer.from(body).toString('base64'),
    },
  };
}

function makePlugin(knowledgeOver: Record<string, unknown> = {}): {
  tools: Map<string, Tool>;
  captured: Array<{ context: unknown; input: unknown }>;
  templateByShaCalls: Array<Record<string, unknown>>;
} {
  const tools = new Map<string, Tool>();
  const captured: Array<{ context: unknown; input: unknown }> = [];
  const templateByShaCalls: Array<Record<string, unknown>> = [];
  const knowledge: Record<string, unknown> = {
    registerContribution: () => () => {},
    registerValidator: () => () => {},
    registerAgentManifest: () => {},
    importSeeds: () => ({}),
    captureSafeAbstract: (context: unknown, input: unknown) => {
      captured.push({ context, input });
      return { status: 'CANDIDATE', knowledgeId: 'k-1', revision: 1 };
    },
    templateBySha: (input: Record<string, unknown>) => {
      templateByShaCalls.push(input);
      return templateFor(String(input.sha256));
    },
    ...knowledgeOver,
  };
  const ctx = {
    clinicalKnowledge: knowledge,
    effect: () => {},
    inject: () => {},
    skills: { register: () => {} },
    tools: { register: (tool: Tool & { name: string }) => { tools.set(tool.name, tool); } },
  };
  apply(ctx as unknown as Context);
  return { tools, captured, templateByShaCalls };
}

function makeCaptureWorkspace(over: { generatedPath?: string; generatedSha?: string; baselineSha?: string } = {}): {
  dir: string;
  relPath: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), 'dvp-review-capture-'));
  mkdirSync(join(dir, 'diff'), { recursive: true });
  writeFileSync(join(dir, 'diff', 'generated.bin'), GENERATED_BYTES);
  writeFileSync(join(dir, 'diff', 'baseline.xlsx'), 'synthetic delivered baseline placeholder');
  const manifest = {
    schemaVersion: 1,
    kind: 'dvp-round-diff',
    roundId: 'R-review',
    runId: 'run-review-1',
    baseline: { path: 'diff/baseline.xlsx', sha256: over.baselineSha ?? BASELINE_SHA },
    generated: { path: over.generatedPath ?? 'diff/generated.bin', sha256: over.generatedSha ?? GENERATED_SHA },
    pages: [{ page: 'EditChecks', baselineRows: 10, generatedRows: 10, matched: 8, differing: 2 }],
    attribution: { t1: 0, t2: 2, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0 },
  };
  writeFileSync(join(dir, 'diff', 'round-diff.json'), JSON.stringify(manifest));
  return { dir, relPath: 'diff/round-diff.json', cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const reasoningPass = (): void => setRoleReasoningValidatorForTests(() => ({ ok: true, issues: [] }));

test('capture 基线核验拒绝 {} / 无模板 / 无正文 / sha 不匹配，匹配含正文模板通过', async () => {
  reasoningPass();
  const badResponses: Array<{ label: string; response: unknown }> = [
    { label: '空对象', response: {} },
    { label: 'template 为 null', response: { template: null } },
    { label: '不含模板正文', response: { template: { pluginId: 'dm-dvp', version: 1, sha256: BASELINE_SHA } } },
    { label: 'sha 不匹配', response: { template: { pluginId: 'dm-dvp', version: 1, sha256: 'f'.repeat(64), assetBase64: Buffer.from('x').toString('base64') } } },
    { label: '正文为空', response: { template: { pluginId: 'dm-dvp', version: 1, sha256: BASELINE_SHA, assetBase64: '' } } },
  ];
  try {
    for (const item of badResponses) {
      const ws = makeCaptureWorkspace();
      try {
        const { tools, captured } = makePlugin({ templateBySha: () => item.response });
        const capture = tools.get('dm_dvp_knowledge_capture');
        assert.ok(capture);
        const result = await capture.execute({ ...VALID_CAPTURE, directory: ws.dir, diffManifestPath: ws.relPath }, exec);
        assert.equal(result.ok, false, `${item.label} 必须被拒`);
        assert.equal(result.code, 'DIFF_BASELINE_NOT_DELIVERED', `${item.label} 错误码`);
        assert.equal(captured.length, 0, `${item.label} 不得触达服务层`);
      } finally {
        ws.cleanup();
      }
    }
    const ws = makeCaptureWorkspace();
    try {
      const { tools, captured, templateByShaCalls } = makePlugin();
      const capture = tools.get('dm_dvp_knowledge_capture');
      assert.ok(capture);
      const result = await capture.execute({ ...VALID_CAPTURE, directory: ws.dir, diffManifestPath: ws.relPath }, exec);
      assert.equal(result.status, 'CANDIDATE');
      assert.equal(captured.length, 1);
      assert.deepEqual(templateByShaCalls, [{ pluginId: 'dm-dvp', sha256: BASELINE_SHA, includeAsset: true }]);
    } finally {
      ws.cleanup();
    }
    const twoParamWs = makeCaptureWorkspace();
    try {
      const twoParam = function (input: { pluginId: string; sha256: string; includeAsset?: boolean }, _extra?: boolean) {
        return templateFor(input.sha256);
      };
      const { tools, captured } = makePlugin({ templateBySha: twoParam });
      const capture = tools.get('dm_dvp_knowledge_capture');
      assert.ok(capture);
      const result = await capture.execute({ ...VALID_CAPTURE, directory: twoParamWs.dir, diffManifestPath: twoParamWs.relPath }, exec);
      assert.equal(result.status, 'CANDIDATE', '不按函数形参个数跳过 templateBySha');
      assert.equal(captured.length, 1);
    } finally {
      twoParamWs.cleanup();
    }
    const noMethodWs = makeCaptureWorkspace();
    try {
      let latestCalls = 0;
      const { tools, captured } = makePlugin({
        templateBySha: undefined,
        templateLatest: () => { latestCalls += 1; return { version: 1, sha256: BASELINE_SHA }; },
      });
      const capture = tools.get('dm_dvp_knowledge_capture');
      assert.ok(capture);
      const result = await capture.execute({ ...VALID_CAPTURE, directory: noMethodWs.dir, diffManifestPath: noMethodWs.relPath }, exec);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'DIFF_BASELINE_UNVERIFIABLE');
      assert.equal(latestCalls, 0, '不得回退到最新版模板');
      assert.equal(captured.length, 0);
    } finally {
      noMethodWs.cleanup();
    }
  } finally {
    setRoleReasoningValidatorForTests(undefined);
  }
});

test('dm_dvp_attribute_round 拒绝进程工作目录之外的 directory', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'dvp-review-attr-outside-'));
  try {
    assert.equal(isWithin(process.cwd(), outside), false, '夹具目录应位于进程工作目录之外');
    const { tools } = makePlugin();
    const tool = tools.get('dm_dvp_attribute_round');
    assert.ok(tool);
    const result = await tool.execute({
      roundId: 'R1', runId: 'run-attr-outside', directory: outside, attribution: [],
    }, exec);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'DIRECTORY_OUTSIDE_WORKSPACE');
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test('compareRound / writeManifestArtifacts / 工具入口拒绝 roundId 目录穿越与非法 ID', () => {
  const badId = (error: unknown): boolean => (error as { code?: string } | null)?.code === 'COMPARE_ARGUMENT_INVALID';
  const outDir = join(tmpdir(), `dvp-review-bad-round-${process.pid}`);
  assert.throws(() => compareRound({
    baselinePath: BASELINE_FIXTURE, generatedPath: GENERATED_FIXTURE, roundId: '../x', runId: 'run-bad', outDir,
  }), badId);
  assert.throws(() => writeManifestArtifacts({
    outDir, roundId: '../x', runId: 'run-bad',
    baselinePath: BASELINE_FIXTURE, generatedPath: GENERATED_FIXTURE,
    baselineBytes: Buffer.alloc(0), generatedBytes: Buffer.alloc(0), pageStats: [],
  }), badId);
  assert.throws(() => executeCompareRoundTool({
    roundId: '../x', runId: 'run-bad', baselinePath: BASELINE_FIXTURE, generatedPath: GENERATED_FIXTURE, outDir,
  }), badId);
  for (const bad of ['', '  ', '.', '..', 'R/../x', 'R\\x']) {
    assert.throws(() => compareRound({
      baselinePath: BASELINE_FIXTURE, generatedPath: GENERATED_FIXTURE, roundId: bad, runId: 'run-bad', outDir,
    }), badId, `roundId 非法：${JSON.stringify(bad)}`);
  }
});

test('isWithin 对已存在路径取真实路径、接受 ..foo 并拒绝工作区外路径', () => {
  const cwd = process.cwd();
  assert.equal(isWithin(cwd, join(cwd, '..foo')), true, '相对路径 ..foo 不是上级目录');
  assert.equal(isWithin(cwd, join(cwd, '..foo', 'generated.xlsx')), true);
  assert.equal(isWithin(cwd, join(cwd, '..')), false);
  assert.equal(isWithin(cwd, join(tmpdir(), 'outside-dvp-review.xlsx')), false);
});

test('dm_dvp_compare_round 接受工作区内以 ..foo 开头的目录路径', () => {
  const weirdDir = mkdtempSync(join(process.cwd(), '..foo-'));
  try {
    const generatedPath = join(weirdDir, 'generated.xlsx');
    writeFileSync(generatedPath, readFileSync(GENERATED_FIXTURE));
    const result = executeCompareRoundTool({
      roundId: 'R-foo', runId: 'run-foo', baselinePath: BASELINE_FIXTURE, generatedPath, outDir: join(weirdDir, 'out'),
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(result.files && existsSync(result.files.manifestPath));
  } finally {
    rmSync(weirdDir, { recursive: true, force: true });
  }
});

test('capture 接受对照工具产出的绝对 generated.path，并仍拒绝进程工作目录之外的路径', async () => {
  reasoningPass();
  const workspace = mkdtempSync(join(process.cwd(), '.dvp-review-compare-'));
  try {
    const outDir = join(workspace, 'out');
    const result = compareRound({
      baselinePath: BASELINE_FIXTURE, generatedPath: GENERATED_FIXTURE, roundId: 'RC1', runId: 'run-compare-1', outDir,
    });
    const manifestPath = result.files.manifestPath;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    const pages = manifest.pages as Array<{ differing: number }>;
    const differing = pages.reduce((sum, page) => sum + page.differing, 0);
    manifest.attribution = { t1: 0, t2: differing, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0 };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const baselineSha = String((manifest.baseline as { sha256: string }).sha256);
    const generatedPath = String((manifest.generated as { path: string }).path);
    assert.equal(isWithin(workspace, generatedPath), false, '夹具生成件位于工作区 cwd 内但在 directory 外');
    const { tools, captured } = makePlugin({ templateBySha: () => templateFor(baselineSha) });
    const capture = tools.get('dm_dvp_knowledge_capture');
    assert.ok(capture);
    const capturedResult = await capture.execute({
      ...VALID_CAPTURE, directory: workspace, diffManifestPath: 'out/round-RC1-diff.json',
    }, exec);
    assert.equal(capturedResult.status, 'CANDIDATE', JSON.stringify(capturedResult));
    assert.equal(captured.length, 1);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
  const ws = makeCaptureWorkspace({ generatedPath: join(tmpdir(), 'dvp-review-external-generated.bin') });
  try {
    assert.equal(isWithin(process.cwd(), join(tmpdir(), 'dvp-review-external-generated.bin')), false);
    const { tools, captured } = makePlugin();
    const capture = tools.get('dm_dvp_knowledge_capture');
    assert.ok(capture);
    const result = await capture.execute({ ...VALID_CAPTURE, directory: ws.dir, diffManifestPath: ws.relPath }, exec);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'DIFF_GENERATED_OUTSIDE_DIRECTORY');
    assert.equal(captured.length, 0);
  } finally {
    ws.cleanup();
    setRoleReasoningValidatorForTests(undefined);
  }
});
