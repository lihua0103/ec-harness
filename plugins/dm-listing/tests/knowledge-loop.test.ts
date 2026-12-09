// 学习闭环：SafeSeed 导入 → CANDIDATE → 已安装验证器复现窄声明 → 事件读取。
// 批准只来自测试注入的固定合成目录 checker（公开 createApprovedAbstractionChecker），不用旧 KnowledgeDraft。
import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {KnowledgeService} from '@ec-clinical/platform-knowledge/service';
import {createApprovedAbstractionChecker} from '@ec-clinical/platform-knowledge/safety';
import {listingMethodSuite,listingMethodSuites} from '../src/knowledge-validators.ts';
import {
  listingSeeds,LISTING_PLUGIN_ID,LISTING_SEED_VERSION,LISTING_SEED_TOPICS,
} from '../src/knowledge-seeds.ts';
import {apply} from '../src/index.ts';

const ctx={pluginId:LISTING_PLUGIN_ID};
const validator={actorId:'exec-1',kind:'validator' as const};
const manifest=JSON.parse(readFileSync(new URL('../knowledge/manifest.json',import.meta.url),'utf8')) as {
  seeds:Array<{knowledgeId:string;topics:string[]}>;
};
/** 部署侧安装目录的测试替身：目录内容（abstraction + 独立编写的 topics）在请求之前固定，不由待测请求生成。 */
const installedCatalogueChecker=()=>createApprovedAbstractionChecker(
  listingSeeds.map((seed)=>({abstraction:seed.abstraction,topics:seed.topics})),
);
const syncRoot=()=>mkdtempSync(join(tmpdir(),'km-loop-sync-'));

let root:string,service:KnowledgeService;
before(async()=>{
  root=await mkdtemp(join(tmpdir(),'km-loop-'));
  service=new KnowledgeService(join(root,'knowledge.sqlite'),{safetyChecker:installedCatalogueChecker()});
  for(const suite of listingMethodSuites)service.registerValidator(LISTING_PLUGIN_ID,suite);
});
after(()=>{service.close();return rm(root,{recursive:true,force:true});});

test('validator suite cases reproduce installed helpers: positive, negative, boundary',async()=>{
  for(const testCase of listingMethodSuite.cases){
    const actual=await listingMethodSuite.execute({} as never,testCase);
    assert.deepEqual(actual,testCase.expected,`case ${testCase.id} 不匹配`);
  }
});

test('SafeSeed import succeeds only with the installed checker and keeps every seed CANDIDATE',()=>{
  const imported=service.importSeeds(LISTING_PLUGIN_ID,LISTING_SEED_VERSION,listingSeeds);
  assert.equal(imported.imported,listingSeeds.length);
  assert.equal(imported.conflicts.length,0);
  for(const seed of listingSeeds){
    const record=service.get(ctx,seed.knowledgeId);
    assert.equal(record.state,'CANDIDATE');
    // 单条 validationStrategy 成为候选的唯一声明；宽方法正文不被当作已验证。
    assert.deepEqual(record.claims,[seed.abstraction.validationStrategy]);
  }
});

test('topic facets and topic keywords both resolve from catalogue-authored topics',()=>{
  // SafeSeed 的 topics 由插件目录独立编写并参与 checker 允许键；平台 safeDraft 会把它们写入记录分面。
  const facet=service.search(ctx,{states:['CANDIDATE'],topics:['intake'],limit:100});
  assert.equal(facet.total,1,'intake 分面必须命中已导入的 intake 种子');
  assert.equal(facet.items[0].knowledgeId,'dm-listing.intake.methods');
  const text=service.search(ctx,{states:['CANDIDATE'],query:'intake',limit:100});
  assert.ok(text.items.some((item)=>item.knowledgeId==='dm-listing.intake.methods'));
  // 分面与代码内主题映射、manifest seeds 三方一致（映射漂移会让工具分面指错）。
  for(const seed of listingSeeds){
    assert.deepEqual(seed.topics,[...(LISTING_SEED_TOPICS[seed.knowledgeId]??[])]);
    const declared=manifest.seeds.find((entry)=>entry.knowledgeId===seed.knowledgeId);
    assert.ok(declared,`${seed.knowledgeId} 未登记进 manifest`);
    assert.deepEqual(declared.topics,[...seed.topics]);
    const record=service.get(ctx,seed.knowledgeId);
    assert.deepEqual(record.topics,[...seed.topics],`${seed.knowledgeId} 记录分面未携带目录 topics`);
  }
});

test('intake seed claims are covered by the installed suite and activate',async()=>{
  const record=service.get(ctx,'dm-listing.intake.methods');
  const receipt=await service.validate(ctx,'dm-listing.intake.methods',record.revision,'dm-listing.intake-suite',validator);
  assert.equal(receipt.passed,true);
  assert.equal(receipt.validationScope,'CONTENT_CLAIMS');
  assert.equal(receipt.state,'ACTIVE');
  assert.deepEqual(receipt.claims.uncovered,[]);
  // 激活后默认检索可见；验证范围以回执为准，宽方法正文未被证明。
  assert.equal(service.search(ctx,{states:['ACTIVE'],query:'intake'}).total,1);
});

test('comparison seed claims are covered by the installed suite and activate',async()=>{
  const record=service.get(ctx,'dm-listing.batch-comparison.methods');
  const receipt=await service.validate(ctx,'dm-listing.batch-comparison.methods',record.revision,'dm-listing.comparison-suite',validator);
  assert.equal(receipt.passed,true);
  assert.equal(receipt.validationScope,'CONTENT_CLAIMS');
  assert.equal(receipt.state,'ACTIVE');
  assert.deepEqual(receipt.claims.uncovered,[]);
  assert.equal(service.search(ctx,{states:['ACTIVE'],query:'比对序列'}).items.some((i)=>i.knowledgeId==='dm-listing.batch-comparison.methods'),true);
});

test('missing checker fails closed before persistence; a catalogue without the seed rejects the whole batch',()=>{
  const bareRoot=syncRoot();
  const bare=new KnowledgeService(join(bareRoot,'knowledge.sqlite'));
  try{
    assert.throws(
      ()=>bare.importSeeds(LISTING_PLUGIN_ID,LISTING_SEED_VERSION,listingSeeds),
      /KNOWLEDGE_SAFETY_UNAVAILABLE/);
    assert.equal(bare.search(ctx,{states:['CANDIDATE']}).total,0);
  }finally{bare.close();rmSync(bareRoot,{recursive:true,force:true});}
  const partialRoot=syncRoot();
  const partial=new KnowledgeService(join(partialRoot,'knowledge.sqlite'),{
    safetyChecker:createApprovedAbstractionChecker([{abstraction:listingSeeds[0].abstraction,topics:listingSeeds[0].topics}]),
  });
  try{
    assert.throws(
      ()=>partial.importSeeds(LISTING_PLUGIN_ID,LISTING_SEED_VERSION,listingSeeds),
      /KNOWLEDGE_SAFETY_REJECTED/);
    assert.equal(partial.search(ctx,{states:['CANDIDATE']}).total,0,'拒绝必须发生在批次持久化之前');
  }finally{partial.close();rmSync(partialRoot,{recursive:true,force:true});}
});

test('legacy KnowledgeDraft capture and unapproved SafeSeed capture stay rejected',()=>{
  assert.throws(()=>service.capture(ctx,{
    knowledgeId:'dm-listing.loop.legacy',scope:'plugin',pluginId:LISTING_PLUGIN_ID,kind:'scenario_method',
    title:'legacy',problemSignal:'x',cause:'x',method:'x',scenarios:[],edc:[],topics:['intake'],
    preconditions:['p'],notApplicable:[],counterexamples:['c'],sources:['s'],
  }),/KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/);
  assert.throws(()=>service.capture(ctx,{knowledgeId:'dm-listing.loop.unapproved',topics:[],cardMeta:null,abstraction:{
    applicability:['合成未批准主题'],method:'合成未批准正文',validationStrategy:'合成未批准断言',
    limitations:['仅合成'],syntheticCases:[{input:'a',expected:'a'}],version:'1.0.0',
  }}),/KNOWLEDGE_SAFETY_REJECTED/);
});

test('re-import is idempotent; changed content without a matching checker is rejected and not persisted',()=>{
  const imported=service.importSeeds(LISTING_PLUGIN_ID,LISTING_SEED_VERSION,listingSeeds);
  assert.equal(imported.imported,0);
  const revised={...listingSeeds[0],abstraction:{...listingSeeds[0].abstraction,method:'合成修订正文'}};
  assert.throws(
    ()=>service.importSeeds(LISTING_PLUGIN_ID,'2026.11.27.2',[revised]),
    /KNOWLEDGE_SAFETY_REJECTED/);
  assert.notEqual(service.get(ctx,listingSeeds[0].knowledgeId).method,'合成修订正文');
});

test('without a deployment checker plugin assembly still mounts and reports seedState degradation',async()=>{
  const assemblyRoot=syncRoot();
  const tools:Array<{name:string;execute:(args:unknown,exec:unknown)=>Promise<string>}>=[];
  let cleanups:Array<()=>unknown>=[];
  const makeContext=(knowledge:Record<string,unknown>)=>({
    clinicalKnowledge:knowledge,
    effect:(fn:()=>unknown)=>{const value=fn();if(typeof value==='function')cleanups.push(value as ()=>unknown);},
    skills:{register:()=>()=>{}},
    tools:{register:(tool:{name:string;execute:(args:unknown,exec:unknown)=>Promise<string>})=>{tools.push(tool);}},
  });
  try{
    // 1) 无 checker：真实服务 importSeeds 失败关闭，apply 只记录 seedState。
    const bare=new KnowledgeService(join(assemblyRoot,'bare.sqlite'));
    try{
      apply(makeContext(bare as unknown as Record<string,unknown>) as never);
      const status=tools.find((tool)=>tool.name==='dm_listing_status');
      assert.ok(status,'插件装配必须完成并注册状态工具');
      const payload=(await status!.execute({},{signal:new AbortController().signal})) as unknown as Record<string, any>;
      assert.equal(payload.seedState.error,'KNOWLEDGE_SAFETY_UNAVAILABLE');
      assert.ok(tools.some((tool)=>tool.name==='dm_listing_list_tasks'),'普通工具不得因种子降级而缺失');
    }finally{bare.close();}
    // 2) 安装 checker：同一装配路径成功导入。
    tools.length=0;cleanups=[];
    const installed=new KnowledgeService(join(assemblyRoot,'installed.sqlite'),{safetyChecker:installedCatalogueChecker()});
    try{
      apply(makeContext(installed as unknown as Record<string,unknown>) as never);
      const status=tools.find((tool)=>tool.name==='dm_listing_status');
      const payload=(await status!.execute({},{signal:new AbortController().signal})) as unknown as Record<string, any>;
      assert.equal(payload.seedState.result.imported,listingSeeds.length);
    }finally{installed.close();}
  }finally{
    for(const cleanup of cleanups)cleanup();
    rmSync(assemblyRoot,{recursive:true,force:true});
  }
});
