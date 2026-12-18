// 知识学习全链（PG 夹具级）：个案开启（sourceEvent 带 semantics）→ 提案（captureSafeAbstract + sourceCaseId，
// listing 主题，候选自带 preconditions/counterexamples/sources）→ 自动验证队 → drain 用既有受信套件
// （knowledge-validators.ts 的固定用例逐条复现窄声明）→ V-02 CAS 激活 → 发布 + bindKnowledge →
// 检索命中 + adoptionGate 六关 → usage facts 留痕 → withdraw 后旧绑定失效、新绑定不含撤回条目、跨 org 不可见。
// 写入口纪律：proposeFromCase 的 draft 提案保持关闭（ADR-0005 D3，KNOWLEDGE_SAFE_ABSTRACT_REQUIRED）；
// 候选唯一公开提案路径是 captureSafeAbstract + sourceCaseId，验证任务在同事务入队（validatorId 只认已注册
// 的动态套件工厂）。批准目录 checker 与验证套件正文都在请求之前固定，不来自待测请求。
// PG 经统一建库入口 createFixtureDatabase 建临时库（ecpknw_ 前缀；运行期零 DROP，库名由夹具先记入
// pc-deferred-drops.txt）；隔离运行器未启用时整文件显式 skip，不伪造通过。
import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readFileSync} from 'node:fs';
import {createFixtureDatabase,DEFERRED_DROP_MANIFEST} from '../../../packages/platform-control/tests/pg-fixture.ts';
import {KnowledgeService} from '@ec-clinical/platform-knowledge/service';
import {PgKnowledgeStore} from '@ec-clinical/platform-knowledge/pg';
import {createApprovedAbstractionChecker} from '@ec-clinical/platform-knowledge/safety';
import {adoptionGate} from '@ec-clinical/platform-knowledge';
import type {AdoptionEligibility,AdoptionGateCode} from '@ec-clinical/platform-knowledge';
import {filterDeclaredEdc} from '@ec-clinical/platform-knowledge/retrieval';
import type {KnowledgeRecord,ValidationSuite} from '@ec-clinical/platform-knowledge/schema';
import {listingMethodSuites} from '../src/knowledge-validators.ts';
import {LISTING_PLUGIN_ID,LISTING_SEED_TOPICS} from '../src/knowledge-seeds.ts';

const PACKAGE_ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'..','..','..');
const SCHEMA=join(PACKAGE_ROOT,'packages','platform-knowledge','pg','knowledge-schema.sql');
const PG_MODULE=join(PACKAGE_ROOT,'packages','platform-control','node_modules','pg');
/** 统一建库入口在 before 里建的临时库（运行期零 DROP；库名已由夹具先记入 pc-deferred-drops.txt）。 */
let DATABASE='',CONNECTION='';
// 隔离运行器标志检查（不开库）：未在本轮隔离运行器内时整文件显式 skip，绝不连共享/普通 PG。
const pgReady=Boolean(process.env.EC_TEST_PG_RUN);

const ctx={pluginId:LISTING_PLUGIN_ID,projectId:'PROJ-CHAIN-1',orgId:'chainorg',region:'eu'};
const otherOrg={pluginId:LISTING_PLUGIN_ID,projectId:'PROJ-CHAIN-1',orgId:'otherorg',region:'eu'};
const manager={actorId:'release:manager',kind:'operator' as const,orgId:'chainorg',region:'eu'};
const dispatcher={actorId:'control:dispatcher',kind:'service' as const,orgId:'chainorg',region:'eu'};
const otherDispatcher={...dispatcher,orgId:'otherorg'};
const operator={actorId:'ops:viewer',kind:'operator' as const,orgId:'chainorg',region:'eu'};

const INTAKE_TOPICS=[...LISTING_SEED_TOPICS['dm-listing.intake.methods']];
/** 候选窄声明取自已装套件 coverage：只复现既有套件逐条验证过的那一句，宽方法正文不进声明。 */
const INTAKE_CLAIM=listingMethodSuites.find((suite)=>suite.id==='dm-listing.intake-suite')!.coverage![0].claims[0];
/** 候选抽象：独立合成的去项目化判据（无项目代号/路径/口令/邮箱），正文不同于种子，窄声明与 intake 种子同句。 */
const candidateAbstraction={
  applicability:[
    'intake 主题：先核对交付文件版本与真实格式，再开始执行',
    'runtime 主题：执行失败先定位失败环节，再只改对应环节，不改交付事实',
  ],
  method:'intake/runtime 主题方法：先确认当前文件版本与真实格式，再按结构件逐项核对列与表结构；'
    +'派生候选保持交付顺序；显式口令优先于派生候选；派生候选列表以空项结尾，避免空口令被跳过。'
    +'方法只给判据，不携带业务常量。',
  validationStrategy:INTAKE_CLAIM,
  limitations:['只覆盖摄入与运行纠错的判据，不替代当前结构件的权威解释','不携带任何项目的文件名、口令或目录结构'],
  syntheticCases:[{input:'合成名 SYN-C.zip',expected:'候选依次为 SYN-C.zip、SYN-C，保持交付顺序'}],
  version:'1.0.0',
};

/** 动态候选验证工厂（部署侧安装代码）：套件正文与 execute 复用 listing 既有受信套件，
 *  只按候选运行时重绑目标与覆盖（candidateDigest=候选摘要、claims=候选声明）。
 *  候选窄声明与任何已装套件的声明都不同句时返回 undefined——任务只会失败关闭，不放宽验证。 */
function listingValidatorFactory(record:KnowledgeRecord):ValidationSuite|undefined{
  const base=listingMethodSuites.find((suite)=>
    suite.coverage?.some((entry)=>entry.claims.some((claim)=>record.claims?.includes(claim))));
  if(!base)return undefined;
  return {
    id:base.id,version:base.version,knowledgeIds:[record.knowledgeId],
    cases:base.cases,execute:base.execute,
    coverage:[{
      knowledgeId:record.knowledgeId,candidateDigest:record.contentDigest,claims:[...(record.claims??[])],
      evidence:base.coverage?.[0]?.evidence,
    }],
  };
}

let store:PgKnowledgeStore|undefined;
let service:KnowledgeService|undefined;
let caseId='',knowledgeId='',revision=0,releaseId='';
let bindId='',bindDigest='';
let boundSnapshot:{context:unknown;records:ReadonlyArray<{knowledgeId:string;revision:number;contentDigest:string}>;snapshotDigest:string}|undefined;

before(()=>{
  if(!pgReady)return;
  // 运行期零 DROP：统一建库入口先记账（pc-deferred-drops.txt）再建库灌 schema，返回的连接串直接可用。
  ({database:DATABASE,url:CONNECTION}=createFixtureDatabase({prefix:'ecpknw_',schemaFiles:[SCHEMA]}));
  store=new PgKnowledgeStore({connectionString:CONNECTION,pgModulePath:PG_MODULE,auditRetryLimit:10});
  // 部署目录 checker：批准 (抽象, listing 主题) 对；目录内容在请求之前固定（内容寻址精确匹配）。
  const catalogue=createApprovedAbstractionChecker([{abstraction:candidateAbstraction,topics:INTAKE_TOPICS}]);
  service=new KnowledgeService(store as never,{safetyChecker:catalogue});
  service.registerValidatorFactory(LISTING_PLUGIN_ID,'dm-listing.intake-suite',listingValidatorFactory);
});
after(()=>{
  if(!pgReady||!store)return;
  service?.close();
  // 运行期零 DROP：清理语义改为记账复核——库名必须已出现在延迟删库清单里（套件结束后批量 DROP）。
  assert.ok(readFileSync(DEFERRED_DROP_MANIFEST,'utf8').split(/\r?\n/).includes(DATABASE),`延迟删库清单缺少本套件的临时库：${DATABASE}`);
});

const skip=pgReady?false:'PostgreSQL 不可达，显式跳过（KNOWLEDGE_PG_UNREACHABLE）';

test('learning case opens with semantics and dedupes by (event, hypothesis) key',{skip},()=>{
  const sourceEvent={
    eventId:'evt-chain-1',contributor:'platform-control',projectionVersion:'1',kind:'run.failed' as const,
    runId:'run-chain-1',payloadVersion:2 as const,
    semantics:{note:'合成个案：intake 候选顺序口径',evidence:{runId:'run-chain-1',inputDigest:'a'.repeat(64)}},
  };
  const opened=service!.learningCaseOpen(ctx,{sourceEvent,hypothesisKey:'intake-order'});
  assert.equal(opened.duplicate,false);
  assert.equal(opened.case.status,'PENDING');
  assert.equal(opened.case.sourceEvent.semantics?.note,'合成个案：intake 候选顺序口径');
  caseId=opened.case.caseId;
  // 重复投递：semantics.evidence 逐项一致才幂等（R9）；仅备注不同容许重投（保留首次备注），同事件同假设返回原个案。
  const reopened=service!.learningCaseOpen(ctx,{
    sourceEvent:{...sourceEvent,semantics:{note:'重复投递的语义段',evidence:{runId:'run-chain-1',inputDigest:'a'.repeat(64)}}},
    hypothesisKey:'intake-order',
  });
  assert.equal(reopened.duplicate,true);
  assert.equal(reopened.case.caseId,caseId);
});

test('proposal goes through captureSafeAbstract with sourceCaseId and lists the case',{skip},()=>{
  // 提案写入口纪律：proposeFromCase 的 draft 提案保持关闭（ADR-0005 D3，由 platform-knowledge 自身
  // 测试覆盖）；PG 存储未挂学习提案台账，其关闭语义在 PG 上不可达——本链只用唯一公开路径
  // captureSafeAbstract + sourceCaseId，listing 主题来自插件目录元数据。
  const captureIdem=randomUUID();
  const captured=service!.captureSafeAbstract(ctx,{
    schemaVersion:1 as const,idempotencyKey:captureIdem,abstraction:candidateAbstraction,
    topics:INTAKE_TOPICS,sourceCaseId:caseId,title:'intake 候选顺序判据',
  },'user:chain-proposer');
  assert.equal(captured.status,'DELIVERED',JSON.stringify(captured));
  knowledgeId=(captured as {knowledgeId:string}).knowledgeId;
  revision=(captured as {revision:number}).revision;
  const record=service!.get(ctx,knowledgeId);
  assert.equal(record.state,'CANDIDATE');
  // 候选自带证据三件套（V-02 激活前提）与目录主题。
  assert.ok(record.preconditions.length>0);
  assert.ok(record.counterexamples.length>0);
  assert.ok(record.sources.length>0);
  assert.deepEqual(record.topics,INTAKE_TOPICS);
  assert.deepEqual(record.claims,[INTAKE_CLAIM]);
  // 个案推进到 PROPOSED，提案人与合成用例留痕。
  const proposed=service!.learningCases(ctx,{caseId})[0]!;
  assert.equal(proposed.status,'PROPOSED');
  assert.equal(proposed.proposal?.proposedBy,'user:chain-proposer');
  assert.ok((proposed.proposal?.syntheticCases?.length ?? 0)>0);
  // 自动验证队：候选落库同事务入队（KNW-07），验证器取自已注册工厂。
  const task=service!.validationTasks(operator,{limit:50}).find((entry)=>entry.knowledgeId===knowledgeId);
  assert.ok(task,'captureSafeAbstract 必须入自动验证队');
  assert.equal(task!.state,'QUEUED');
  assert.equal(task!.validatorId,'dm-listing.intake-suite');
  // 同幂等键同内容重放：返回原回执（duplicate），不产生第二个候选。
  const replay=service!.captureSafeAbstract(ctx,{
    schemaVersion:1 as const,idempotencyKey:captureIdem,abstraction:candidateAbstraction,
    topics:INTAKE_TOPICS,sourceCaseId:caseId,title:'intake 候选顺序判据',
  },'user:chain-proposer');
  assert.equal(replay.status,'DELIVERED');
  assert.equal((replay as {duplicate:boolean}).duplicate,true);
  assert.equal((replay as {knowledgeId:string}).knowledgeId,knowledgeId);
});

test('drain validates with the installed listing suite and activates via V-02 CAS',{skip},async()=>{
  // 有界调度：V-01 签发 → 已装套件逐例复现窄声明 → V-02 CAS 激活（事务内复读修订与撤回台账）。
  const drained=await service!.drainValidationTasks({executorId:'validator:knowledge-chain',maxAttempts:2});
  assert.equal(drained.claimed,1);
  assert.equal(drained.activated,1);
  assert.equal(drained.notActivated,0);
  assert.equal(drained.dead,0);
  const activated=service!.get(ctx,knowledgeId);
  assert.equal(activated.state,'ACTIVE');
  assert.deepEqual(activated.claims,[INTAKE_CLAIM]);
  // V-03 结局投影：激活留痕（ANALYSED + 回执摘要），只增不改。
  const outcome=service!.queryValidationOutcome(dispatcher,{pluginId:LISTING_PLUGIN_ID,knowledgeId});
  assert.equal(outcome.outcomes[0].kind,'ANALYSED');
  assert.ok(outcome.lastActivation?.receiptDigest);
});

test('published release binds to the run; retrieval and declared-EDC filter both admit it',{skip},()=>{
  const published=service!.publishRelease(manager,{
    pluginId:LISTING_PLUGIN_ID,audience:'org:chainorg',
    entries:[{knowledgeId,revision}],expectedVersion:0,
  });
  releaseId=published.release.releaseId;
  const bind=service!.bindKnowledge(dispatcher,{
    pluginId:LISTING_PLUGIN_ID,projectId:'PROJ-CHAIN-1',appId:'app-chain',appVersion:'1.0.0',
    releaseDigest:'release-digest-chain-1',idempotencyKey:'bind:chain:1',expectedReleaseVersion:1,
  });
  assert.equal(bind.snapshot.total,1);
  assert.equal(bind.policy.mode,'PINNED');
  assert.deepEqual(bind.snapshot.records.map((ref)=>ref.knowledgeId),[knowledgeId]);
  bindId=bind.bindId;
  bindDigest=bind.bindDigest;
  boundSnapshot={context:bind.snapshot.context,records:bind.snapshot.records,snapshotDigest:bind.snapshot.snapshotDigest};
  service!.setRunBindingResolver((runId)=>(runId==='run-chain-1'?{bindId,context:ctx}:undefined));
  const pinned=service!.readPinned(ctx,{runId:'run-chain-1',pluginId:LISTING_PLUGIN_ID,projectId:'PROJ-CHAIN-1'});
  assert.equal(pinned.evidence.status,'BOUND');
  assert.deepEqual(pinned.items.map((item)=>item.knowledgeId),[knowledgeId]);
  // 激活后默认检索可见；候选未声明 appliesTo，声明式 EDC 收窄原样放行（不猜族）。
  const hit=service!.search(ctx,{states:['ACTIVE'],query:'intake'});
  assert.ok(hit.items.some((item)=>item.knowledgeId===knowledgeId),'检索必须命中已激活候选');
  const activated=service!.get(ctx,knowledgeId);
  const filtered=filterDeclaredEdc([activated] as never,{edcFamily:'medidata-rdc'});
  assert.equal(filtered.kept.length,1);
  assert.equal(filtered.excluded.length,0);
});

test('adoptionGate passes a fully eligible decision and rejects each missing gate',{skip},()=>{
  const eligible={caseId,category:'transferable-experience' as const,deprojected:true,deduplicated:true,independentlyVerified:true,audiencePublished:true};
  assert.equal(adoptionGate(eligible),null);
  // 六关逐一：类别可迁移 → 已去项目化 → 已去重 → 已独立检验 → 已发布；任一未过给出稳定拒绝码。
  const gates:[Partial<AdoptionEligibility>,AdoptionGateCode][]=[
    [{category:'no-reuse' as const},'TRIAGE_NOT_TRANSFERABLE'],
    [{deprojected:false},'TRIAGE_NOT_DEPROJECTED'],
    [{deduplicated:false},'TRIAGE_NOT_DEDUPLICATED'],
    [{independentlyVerified:false},'TRIAGE_NOT_INDEPENDENTLY_VERIFIED'],
    [{audiencePublished:false},'TRIAGE_AUDIENCE_UNPUBLISHED'],
  ];
  for(const [override,code] of gates)assert.equal(adoptionGate({...eligible,...override}),code);
});

test('usage facts ledger keeps recalled, cited and final-outcome facts for the run',{skip},()=>{
  const cited=service!.cite(ctx,'run-chain-1',boundSnapshot as never,[{knowledgeId,revision}]);
  assert.equal(cited.recorded.length,1);
  service!.recordRunKnowledgeUsage(dispatcher,{runId:'run-chain-1',usages:[{knowledgeId,revision,outcome:'SUCCEEDED' as const}]});
  const conn=store!.getConnection();
  const kinds=conn.query('SELECT kind FROM knowledge_usage_facts WHERE run_id=? ORDER BY kind',['run-chain-1']).map((row)=>String(row.kind));
  assert.deepEqual(kinds,['CITED','FINAL_OUTCOME','RECALLED']);
});

test('withdraw degrades old runs, empties new bindings and is not revived by re-publication',{skip},()=>{
  const withdrawal=service!.withdrawRelease(manager,releaseId,'合成撤回：断言撤回链','OTHER');
  assert.equal(withdrawal.entries.length,1);
  // 旧 Run：绑定不漂移，但撤回条目逐条不可取正文。
  const after=service!.readPinned(ctx,{runId:'run-chain-1',pluginId:LISTING_PLUGIN_ID,projectId:'PROJ-CHAIN-1'});
  assert.equal(after.evidence.status,'DEGRADED');
  assert.deepEqual(after.items,[]);
  assert.ok(after.evidence.excluded.some((entry)=>entry.knowledgeId===knowledgeId&&entry.reason==='WITHDRAWN'));
  const revalidated=service!.revalidateBinding(dispatcher,{bindId,bindDigest});
  assert.equal(revalidated.valid,false);
  assert.equal(revalidated.reason,'WITHDRAWN_ENTRIES');
  // 撤回后新绑定：如实为空，不冒充可用。
  const bindB=service!.bindKnowledge(dispatcher,{
    pluginId:LISTING_PLUGIN_ID,projectId:'PROJ-CHAIN-1',appId:'app-chain',appVersion:'1.0.0',
    releaseDigest:'release-digest-chain-2',idempotencyKey:'bind:chain:2',expectedReleaseVersion:1,
  });
  assert.equal(bindB.snapshot.total,0);
  assert.equal(bindB.policy.mode,'EMPTY_PINNED');
  // 重新发布同一修订也不复活：撤回台账按 knowledge+revision 过滤新清单。
  service!.publishRelease(manager,{
    pluginId:LISTING_PLUGIN_ID,audience:'org:chainorg',
    entries:[{knowledgeId,revision}],expectedVersion:1,
  });
  const bindC=service!.bindKnowledge(dispatcher,{
    pluginId:LISTING_PLUGIN_ID,projectId:'PROJ-CHAIN-1',appId:'app-chain',appVersion:'1.0.0',
    releaseDigest:'release-digest-chain-3',idempotencyKey:'bind:chain:3',expectedReleaseVersion:2,
  });
  assert.equal(bindC.snapshot.total,0);
});

test('cross-org contexts cannot see the knowledge, the case or the bindings',{skip},()=>{
  assert.throws(()=>service!.get(otherOrg,knowledgeId),/KNOWLEDGE_NOT_FOUND/);
  assert.equal(service!.search(otherOrg,{states:['ACTIVE']}).total,0);
  assert.deepEqual(service!.learningCases(otherOrg,{caseId}),[]);
  assert.throws(()=>service!.getBinding(otherDispatcher,{bindId}),/KNOWLEDGE_BIND_NOT_FOUND/);
});
