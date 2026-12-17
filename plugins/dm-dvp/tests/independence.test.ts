// Independence: dm-dvp must load with the platform bundle and nothing from dm-listing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import Tools from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import Skills from '@deepseek-ai/dsh-skill';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFixtureDatabase } from '../../../packages/platform-control/tests/pg-fixture.ts';

// PG 注入夹具：经统一建库入口 createFixtureDatabase 在本轮隔离实例上建临时库（运行期零 DROP，
// 库名由夹具先记入 pc-deferred-drops.txt 再灌 schema，套件结束后批量 DROP）；隔离运行器未启用时
// 显式 skip——挂载合同测的是工具/技能注册与 dispose，不测存储后端本身。
const SCHEMA = fileURLToPath(new URL('../../../packages/platform-knowledge/pg/knowledge-schema.sql', import.meta.url));
import * as Plugin from '../src/index.ts';
import * as PlatformKnowledge from '@ec-clinical/platform-knowledge/cordis';
import { createApprovedAbstractionChecker } from '@ec-clinical/platform-knowledge/safety';
import { dvpSeeds } from '../src/knowledge-seeds.ts';

test('dm-dvp mounts with the platform knowledge bundle and no dm-listing package', async (t) => {
  if (!process.env.EC_TEST_PG_RUN) return t.skip('隔离 PG 运行器未启用（EC_TEST_PG_RUN 缺失）：挂载合同显式跳过');
  const { url: CONNECTION } = createFixtureDatabase({ prefix: 'ecpknw_', schemaFiles: [SCHEMA] });
  const ctx = new Context();
  const root = await mkdtemp(join(tmpdir(), 'dvp-alone-'));
  const previousHome = process.env.DSH_HOME;
  const previousPgUrl = process.env.KNOWLEDGE_PG_URL;
  process.env.DSH_HOME = root;
  process.env.KNOWLEDGE_PG_URL = CONNECTION;
  try {
    // alpha.4 SystemPrompt needs the sessionProjections service chain, which this
    // bundle cannot resolve; the prompt is not what this test mounts DVP against.
    ctx.provide('systemPrompt', { tools: () => () => {} } satisfies Pick<Context['systemPrompt'], 'tools'>);
    await ctx.plugin(Tools);
    // alpha.4 resolves tool lookups through a mounted root; install the native one as the host does.
    ctx.tools.setRoot(new NativeToolRegistry());
    await ctx.plugin(Skills);
    ctx.provide('clinicalKnowledgeSafetyChecker', createApprovedAbstractionChecker(
      dvpSeeds.map(seed => ({ abstraction: seed.abstraction, topics: seed.topics })),
    ));
    // PG-only：不传 storePath，缺省按权威存储工厂（KNOWLEDGE_PG_URL → PG）装配。
    await ctx.plugin(PlatformKnowledge);
    const fiber = ctx.plugin(Plugin);
    await fiber;
    assert(ctx.tools.get('dm_dvp_status'));
    assert(ctx.tools.get('dm_dvp_parse_workbook'));
    assert(ctx.tools.get('platform_knowledge_search'));
    assert(ctx.clinicalKnowledge);
    assert(ctx.clinicalKnowledge.search({ pluginId: 'dm-dvp' }, { states: ['CANDIDATE'] }).total >= 6);
    await fiber.dispose();
    assert.equal(ctx.tools.get('dm_dvp_status'), undefined);
    assert(ctx.tools.get('platform_knowledge_search'), 'platform tools survive DVP disposal');
  } finally {
    await ctx.fiber.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    if (previousPgUrl === undefined) delete process.env.KNOWLEDGE_PG_URL; else process.env.KNOWLEDGE_PG_URL = previousPgUrl;
    await rm(root, { recursive: true, force: true });
  }
});

test('dm-dvp source and package metadata contain no dm-listing dependency', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const files = await readdir(join(root, 'src'), { recursive: true });
  const imports = [];
  for (const file of files.filter((name) => name.endsWith('.ts'))) {
    const text = await readFile(join(root, 'src', file), 'utf8');
    if (/(?:from\s*|import\s*\()\s*['"][^'"]*dm-listing/.test(text)) imports.push(`src/${file}`);
  }
  assert.deepEqual(imports, []);
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  assert.equal(JSON.stringify(pkg).includes('dm-listing'), false);
});