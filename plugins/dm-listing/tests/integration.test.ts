import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import Tools from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import Skills from '@deepseek-ai/dsh-skill';
import Questions from '@deepseek-ai/dsh-user-questions';
import * as Plugin from '../src/index.ts';
import * as PlatformKnowledge from '@ec-clinical/platform-knowledge/cordis';
import { createApprovedAbstractionChecker } from '@ec-clinical/platform-knowledge/safety';
import { listingSeeds } from '../src/knowledge-seeds.ts';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createFixtureDatabase} from '../../../packages/platform-control/tests/pg-fixture.ts';

// PG 注入夹具：经统一建库入口 createFixtureDatabase 在本轮隔离实例上建临时库（运行期零 DROP，
// 库名由夹具先记入 pc-deferred-drops.txt 再灌 schema，套件结束后批量 DROP）；隔离运行器未启用时
// 显式 skip——挂载合同测的是工具/技能注册与 dispose，不测存储后端本身。
const SCHEMA=fileURLToPath(new URL('../../../packages/platform-knowledge/pg/knowledge-schema.sql',import.meta.url));

test('real Cordis services mount and dispose tools/knowledge without changing ordinary tools',async(t)=>{
  if(!process.env.EC_TEST_PG_RUN)return t.skip('隔离 PG 运行器未启用（EC_TEST_PG_RUN 缺失）：挂载合同显式跳过');
  const {url:CONNECTION}=createFixtureDatabase({prefix:'ecpknw_',schemaFiles:[SCHEMA]});
  const ctx=new Context();
  const root=await mkdtemp(join(tmpdir(),'listing-platform-integration-')),previousHome=process.env.DSH_HOME,previousPgUrl=process.env.KNOWLEDGE_PG_URL;
  process.env.DSH_HOME=root;
  process.env.KNOWLEDGE_PG_URL=CONNECTION;
  try{
    // alpha.4 SystemPrompt needs the sessionProjections service chain, which this
    // bundle cannot resolve; the prompt is not what this test mounts Listing against.
    ctx.provide('systemPrompt',{tools:()=>()=>{}} satisfies Pick<Context['systemPrompt'],'tools'>);
    await ctx.plugin(Tools);
    // alpha.4 resolves tool lookups through a mounted root; install the native one as the host does.
    ctx.tools.setRoot(new NativeToolRegistry());
    await ctx.plugin(Skills);await ctx.plugin(Questions);
    ctx.provide('clinicalKnowledgeSafetyChecker',createApprovedAbstractionChecker(
      listingSeeds.map(seed=>({abstraction:seed.abstraction,topics:seed.topics})),
    ));
    // PG-only：不传 storePath，缺省按权威存储工厂（KNOWLEDGE_PG_URL → PG）装配。
    await ctx.plugin(PlatformKnowledge,{reviewTools:true});
    const fiber=ctx.plugin(Plugin);await fiber;
    assert(ctx.tools.get('dm_listing_open_demo'));
    assert(ctx.tools.get('dm_listing_validate_synthetic'));
    assert(ctx.tools.get('dm_listing_prepare_delivery'));
    assert(ctx.tools.get('dm_listing_recover_interrupted'));
    assert.equal((await ctx.skills.get('dm-listing'))?.name,'dm-listing');
    assert.equal((await ctx.skills.get('dm-listing-manual-methods'))?.name,'dm-listing-manual-methods');
    assert(ctx.tools.get('dm_listing_manual_methods'));
    assert.equal((await ctx.skills.get('dm-listing-scenario-methods'))?.name,'dm-listing-scenario-methods');
    assert(ctx.tools.get('dm_listing_scenario_methods'));
    // Listing 注册四个技能，平台另注册本测试显式启用的 knowledge-review。
    assert.equal((await ctx.skills.list()).length,5);
    await fiber.dispose();
    assert.equal(ctx.tools.get('dm_listing_open_demo'),undefined);
    // Listing 技能随插件卸载撤销，平台的 knowledge-review 继续可用。
    assert.equal((await ctx.skills.list()).length,1);
    assert(ctx.tools.get('platform_knowledge_search'),'platform tools survive Listing disposal');
    assert(ctx.clinicalKnowledge);
    assert.equal(ctx.clinicalKnowledge.search({pluginId:'dm-listing'},{states:['CANDIDATE']}).total,6,'seed history survives contribution disposal');
  }finally{
    await ctx.fiber.dispose();
    if(previousHome===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=previousHome;
    if(previousPgUrl===undefined)delete process.env.KNOWLEDGE_PG_URL;else process.env.KNOWLEDGE_PG_URL=previousPgUrl;
    await rm(root,{recursive:true,force:true});
  }
});
test('real question service dispatches trusted answers and rejects cancelled requests',async()=>{
  const ctx=new Context();
  try{
    await ctx.plugin(Questions);
    ctx.on('user-questions/request',async request=>({answers:request.questions.map(q=>({id:q.id,selected:[q.options![0].label]}))}));
    const answer=await ctx.userQuestions.ask({questions:[{id:'select',question:'Which sheet?',options:[{label:'Manual Review'}]}]});
    assert.equal(answer.answers[0].selected[0],'Manual Review');
    const controller=new AbortController();controller.abort();
    await assert.rejects(ctx.userQuestions.ask({questions:[{id:'select',question:'Which sheet?'}],signal:controller.signal}),/aborted/);
  }finally{await ctx.fiber.dispose();}
});
test('reported plugin version follows the shipped package.json instead of a hardcoded copy',async()=>{
  const manifest=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8')) as {version?:unknown};
  assert.equal(typeof manifest.version,'string');
  assert.equal(Plugin.LISTING_PLUGIN_VERSION,manifest.version);
});
