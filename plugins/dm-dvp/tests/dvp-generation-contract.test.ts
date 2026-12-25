/** A01-02 r9：模型可见生成契约——coverage_plan 清单输入互斥（同给静默丢参缺陷回归）、
 *  validate_rules 机判状态 validationStatus、SKILL 指南可见性（非 Run 纪律 / DATE_WINDOW 全键 /
 *  DateDiffDays(end, start) 双守卫 / fieldLevel 义务 / preview 正式同口径）。
 *  夹具全部合成；ctx 桩只提供 apply 用到的注册面；不触业务资料与真实工作簿。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.ts';
import * as generationContract from '../src/generation-contract.js';
import { assertExclusiveManifestInput, assertTemporalScanArgs, ruleValidationStatus } from '../src/generation-contract.js';
import { DvpError } from '../src/parse.js';

// P-01：工具层 directory 白名单在本文件进程内启用，放行本测试用的 tmpdir 工作区。
process.env.DM_WORKSPACE_ROOTS = realpathSync(tmpdir());

interface Tool {
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
  description?: string;
  parameters?: { properties: Record<string, { description?: string }> };
}

/** 只实现 apply 用到的注册面；工具逐个捕获后用自造 exec 桩直呼 execute，并捕获注册的 SKILL 内容。
 *  r10-I1（产品/QA/主控确认，对齐已修 write-formal-chain 夹具）：有意测试非 Run 的用例按真实语义
 *  显式声明宿主上下文 NOT_APPLICABLE（不伪造检索账）；bareHost:true 撤除声明、badContext:true 让
 *  retrievalContext 读取抛错——用于验证未知宿主/异常声明被门禁 UNVERIFIED 先于业务拦截。 */
function pluginTools(options: { bareHost?: boolean; badContext?: boolean } = {}): { tools: Map<string, Tool>; skillContent: string } {
  const tools = new Map<string, Tool>();
  let skillContent = '';
  const retrievalContext = options.bareHost
    ? undefined
    : options.badContext
      ? () => { throw new Error('合成 retrievalContext 读取失败'); }
      : () => ({ status: 'NOT_APPLICABLE' as const });
  const ctx = {
    clinicalKnowledge: {
      registerContribution: () => () => {},
      registerValidator: () => () => {},
      registerAgentManifest: () => {},
      importSeeds: () => ({}),
      ...(retrievalContext ? { retrievalContext } : {}),
    },
    effect: () => {},
    inject: () => {},
    skills: { register: (skill: { content?: string }) => { skillContent = skill?.content ?? ''; } },
    tools: {
      register: (tool: Tool & { name: string }) => {
        tools.set(tool.name, tool);
      },
    },
  };
  apply(ctx as unknown as Context);
  return { tools, skillContent };
}

test('coverage_plan: giving manifestPath and anchorsJson together is refused with a distinct structured reason', async (t) => {
  const { tools } = pluginTools();
  const coverage = tools.get('dm_dvp_coverage_plan');
  assert.ok(coverage, 'dm_dvp_coverage_plan is registered');
  const directory = mkdtempSync(join(tmpdir(), 'dm-dvp-gen-contract-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const exec = { signal: new AbortController().signal };
  const manifest = JSON.stringify({ schemaVersion: 1, kind: 'dvp-coverage-manifest', anchors: [] });
  const receiptOf = async (args: Record<string, unknown>) =>
    (await coverage.execute({ directory, ...args }, exec)) as { ok: boolean; code: string; detail: string };
  // 同给：显式拒绝，不再静默丢参；结构 reason=BOTH_INPUTS 为稳定 token，不只靠文案。
  const both = await receiptOf({ manifestPath: 'plan.json', anchorsJson: manifest });
  assert.equal(both.ok, false);
  assert.equal(both.code, 'COVERAGE_MANIFEST_INVALID');
  assert.match(both.detail, /reason=BOTH_INPUTS/);
  assert.match(both.detail, /同时给出/);
  // 全缺：既有结构原因保持不变，结构 reason=NO_INPUT。
  const neither = await receiptOf({});
  assert.equal(neither.code, 'COVERAGE_MANIFEST_INVALID');
  assert.match(neither.detail, /reason=NO_INPUT/);
  assert.match(neither.detail, /二选一必填/);
  assert.notEqual(both.detail, neither.detail, '同给与全缺两种非法组合必须给出不同的结构原因');
  // 参数描述同样写明同给拒绝（模型可见契约）。
  const props = coverage.parameters?.properties ?? {};
  assert.match(String(props.manifestPath?.description ?? ''), /同时给出/);
  assert.match(String(props.anchorsJson?.description ?? ''), /同时给出/);
});

test('assertExclusiveManifestInput reuses the existing COVERAGE_MANIFEST_INVALID error system', () => {
  assert.throws(
    () => assertExclusiveManifestInput({ manifestPath: 'a.json', anchorsJson: '{}' }),
    (error: unknown) => {
      assert.ok(error instanceof DvpError);
      assert.equal((error as DvpError).code, 'COVERAGE_MANIFEST_INVALID');
      assert.match((error as Error).message, /reason=BOTH_INPUTS/);
      assert.match((error as Error).message, /同时给出/);
      return true;
    },
  );
  assert.throws(
    () => assertExclusiveManifestInput({}),
    (error: unknown) => {
      assert.ok(error instanceof DvpError);
      assert.equal((error as DvpError).code, 'COVERAGE_MANIFEST_INVALID');
      assert.match((error as Error).message, /reason=NO_INPUT/);
      assert.match((error as Error).message, /二选一必填/);
      return true;
    },
  );
  assert.doesNotThrow(() => assertExclusiveManifestInput({ manifestPath: 'a.json' }));
  assert.doesNotThrow(() => assertExclusiveManifestInput({ anchorsJson: '{}' }));
});

// r10-I1（产品/QA/主控确认）：门禁顺序不动——未知宿主（无声明）与异常声明都先于业务结构校验被
// KNOWLEDGE_RETRIEVAL_UNVERIFIED 拒绝；这里用互斥非法组合验证拦截顺序，不放宽门禁。
// 门禁先行意味着拒绝发生在任何文件系统访问之前：directory 用静态不存在路径，不建临时资源。
test('coverage_plan on a bare host (no retrievalContext declaration) is refused UNVERIFIED before the mutex check', async () => {
  const { tools } = pluginTools({ bareHost: true });
  const coverage = tools.get('dm_dvp_coverage_plan');
  assert.ok(coverage, 'dm_dvp_coverage_plan is registered');
  const exec = { signal: new AbortController().signal };
  const receipt = (await coverage.execute(
    {
      directory: join('D:/', 'dm-dvp-r10i1-nonexistent', 'bare'),
      manifestPath: 'plan.json',
      anchorsJson: '{"schemaVersion":1,"kind":"dvp-coverage-manifest","anchors":[]}',
    },
    exec,
  )) as { ok: boolean; code: string };
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, 'KNOWLEDGE_RETRIEVAL_UNVERIFIED');
});

test('coverage_plan with a throwing retrievalContext declaration is refused UNVERIFIED, not treated as non-Run', async () => {
  const { tools } = pluginTools({ badContext: true });
  const coverage = tools.get('dm_dvp_coverage_plan');
  assert.ok(coverage, 'dm_dvp_coverage_plan is registered');
  const exec = { signal: new AbortController().signal };
  const receipt = (await coverage.execute(
    { directory: join('D:/', 'dm-dvp-r10i1-nonexistent', 'bad') }, exec,
  )) as { ok: boolean; code: string };
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, 'KNOWLEDGE_RETRIEVAL_UNVERIFIED');
});

test('validate_rules: summary.validationStatus is machine-judged BLOCKED / NO_BLOCKING_ISSUES', async () => {
  const { tools } = pluginTools();
  const validate = tools.get('dm_dvp_validate_rules');
  assert.ok(validate, 'dm_dvp_validate_rules is registered');
  const exec = { signal: new AbortController().signal };
  const empty = (await validate.execute({ rulesJson: '[]' }, exec)) as {
    summary: { rules: number; blocking: number; validationStatus: string };
  };
  assert.equal(empty.summary.rules, 0);
  assert.equal(empty.summary.blocking, 0);
  assert.equal(empty.summary.validationStatus, 'NO_BLOCKING_ISSUES');
  // 机判映射：只叫 BLOCKED / NO_BLOCKING_ISSUES，不叫 pass。
  assert.equal(ruleValidationStatus(0), 'NO_BLOCKING_ISSUES');
  assert.equal(ruleValidationStatus(2), 'BLOCKED');
  const description = String(validate.description ?? '');
  assert.match(description, /validationStatus/);
  assert.match(description, /BLOCKED/);
  assert.match(description, /禁止自报通过/);
  assert.match(description, /不代表写簿放行/);
});

test('skill guide makes the generation contract visible to the model', () => {
  const { skillContent } = pluginTools();
  assert.ok(skillContent.includes('dm-dvp'), 'the skill content must be captured');
  // 非 Run 纪律：不编 runId、不调仅绑定方法、方法走已授权 platform_knowledge_search；记录不代表采用。
  assert.match(skillContent, /非 Run 环境不得编造 runId/);
  assert.match(skillContent, /platform_knowledge_search 获取/);
  assert.match(skillContent, /不代表知识已被采用/);
  assert.match(skillContent, /NOT_APPLICABLE/);
  // 清单唯一路径与闭形；DATE_WINDOW 真实全键 + DateDiffDays(end, start) 双守卫。
  assert.match(skillContent, /唯一清单输入路径/);
  assert.match(skillContent, /DateDiffDays\(end, start\)/);
  assert.match(skillContent, /minInclusive\/maxInclusive/);
  assert.match(skillContent, /双非空守卫/);
  // FieldEditChecks 须交 fieldLevel；preview 与正式同口径。
  assert.match(skillContent, /必须交 fieldLevel 区/);
  assert.match(skillContent, /preview 与正式写簿同口径/);
});

// r11（用户裁定：程序未能验证不等于临床错误，不限制死模型推理）：不存在写簿「未核即拒」整簿前置
// ——assertTemporalWritable 已移除且回归钉住；指南不规定推理顺序/固定检索主题次数/必采种子；
// scan 孤立 digest 拒是工具入参契约，保留。夹具合成，不触业务资料。
test('temporal contract: no write-time unverified hard reject; scan orphan digest stays a tool-input contract', () => {
  assert.equal('assertTemporalWritable' in generationContract, false, '未核窗整簿拒绝不得存在（r11 移除回归）');
  assert.throws(
    () => assertTemporalScanArgs({ expectedTemporalDigest: 'a'.repeat(64) }),
    (error: unknown) => error instanceof DvpError && (error as DvpError).code === 'ALS_TEMPORAL_PAGE_DIGEST_REQUIRED',
  );
  assert.doesNotThrow(() => assertTemporalScanArgs({ temporalOffset: 0, expectedTemporalDigest: 'a'.repeat(64) }));
  assert.doesNotThrow(() => assertTemporalScanArgs({ temporalOffset: 0 }));
  assert.doesNotThrow(() => assertTemporalScanArgs({}));
});

test('skill guide stays descriptive: no prescribed reasoning order, fixed topics/counts, or must-adopt seeds', () => {
  const { skillContent } = pluginTools();
  assert.equal(skillContent.includes('五个主题各检索一次'), false, '不规定固定检索主题与次数');
  assert.equal(skillContent.includes('必须实际采用'), false, '不规定必采种子');
  assert.equal(skillContent.includes('首轮'), false, '不规定首轮/续扫推理顺序');
  assert.equal(skillContent.includes('写簿拒绝（应写清单可放行）'), false, '不存在未核窗整簿拒绝文案');
  assert.match(skillContent, /按适用性评估/, '参考知识按适用性评估');
  assert.match(skillContent, /程序未能验证不等于临床错误/, '未核不等于临床错误如实写明');
  assert.match(skillContent, /没有记录会拒绝/, '检索门现状如实说明（暂不改 retrieval-gate）');
});
