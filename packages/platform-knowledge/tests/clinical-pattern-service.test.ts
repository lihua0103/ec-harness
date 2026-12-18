import { approvedReview } from './fixtures/clinical-acceptance.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KnowledgeService, type KnowledgeStoreLike } from '../src/service.js';
import { digest, type KnowledgeRecord } from '../src/schema.js';
import type { LearningCaseRecord } from '../src/learning.js';
import type { ResolveClinicalGrant } from '../src/learning/clinical-patterns.js';

const tenant = { orgId: 'T1', region: 'EU' };
const pluginId = 'dm-dvp';
const principal = { ...tenant, actorId: 'owner', kind: 'operator' as const, pluginIds: [pluginId] };
const input = { pluginId, cases: ['a','b'].map(caseId => ({ projectId: 'study-' + caseId, caseId })) };

// Exercise the actual service, case scope and clinical validation. Replace persistence and identity only.
function fixture() {
  const cases = new Map<string, LearningCaseRecord>();
  const revisions = new Map<string, KnowledgeRecord>();
  const head = new Map<string, KnowledgeRecord>();
  const withdrawn = new Set<string>();
  let reads = 0;
  const store = {
    flags: (_name: string): {value: string} | undefined => undefined,
    regionRevocationState: () => ({revocations: 0, floor: 0, enrolled: false}),
    transaction: <T>(fn: () => T) => fn(),
    learningCaseGet: (key: string) => { reads++; return cases.get(key); },
    get: (key: string, rev: number|undefined, namespace: typeof tenant) => {
      assert.equal(namespace.orgId, tenant.orgId);
      assert.equal(namespace.region, tenant.region);
      return rev === undefined ? head.get(key) : revisions.get(key);
    },
    recentEvents: (key: string) => approvedReview(cases.get(key.slice(2))!, revisions.get(key)!.contentDigest),
    releaseWithdrawal: (key: string) => withdrawn.has(key) ? {releaseId:'withdrawn'} : undefined,
  };
  const service = new KnowledgeService(store as unknown as KnowledgeStoreLike);
  const receipts = new Map<string, {caseId:string; knowledgeId:string; revision:number; contentDigest:string;
    sourceDigest:string; reviewerId:string; independent:boolean}>();
  for (const {projectId, caseId} of input.cases) {
    const knowledgeId = 'K-' + caseId;
    const runId = 'Run-' + caseId;
    const sourceEvent: LearningCaseRecord['sourceEvent'] = {
      contributor:'platform-control', projectionVersion:'l01-case/1', eventId:`revision:${runId}:correction:C-${caseId}`, runId,
      kind:'revision.manual_edited', payloadVersion:2, artifactDigest:digest([runId]), semantics:{
        note:'PROTOCOL', evidence:{runId, correctionId:'C-' + caseId, artifactDigest:digest([runId]), artifactRef:digest([runId,caseId])},
        clinical:{roleId:'clinical.dm',scenario:'dvp.produce',edc:'RAVE1',baseline:'V2',visit:'W6',
          form:'LAB',field:'RESULT',condition:'SCHEDULED',before:'OPTIONAL',after:'REQUIRED',reasonCode:'PROTOCOL'},
      },
    };
    const contentDigest = digest([knowledgeId]);
    cases.set(caseId,{...tenant,caseId,pluginId,projectId,status:'PROPOSED',sourceEvent,hypothesisKey:'CORRECTION',
      createdAt:'2026-12-17',updatedAt:'2026-12-17',proposal:{
        knowledgeId,revision:1,sourceCaseId:caseId,proposedAt:'2026-12-17',proposedBy:'author',
      }});
    const revision = {...tenant,pluginId,scope:'plugin',knowledgeId,revision:1,state:'ACTIVE',contentDigest} as KnowledgeRecord;
    revisions.set(knowledgeId,revision);
    head.set(knowledgeId,revision);
    receipts.set(caseId,{caseId,knowledgeId,revision:1,contentDigest,sourceDigest:digest(sourceEvent),
      reviewerId:'independentQC',independent:true});
  }
  const grant: ResolveClinicalGrant = ({caseId}) => ({
    authorized:true, familyId:'F-' + caseId, original:true, use:'LEARNING', review:receipts.get(caseId),
  });
  const summarize = () => service.clinicalPatterns(principal,input,grant);
  return {service,store,grant,summarize,receipts,cases,revisions,head,withdrawn,reads:()=>reads};
}

test('operator receives aggregate support from verified active cases only',()=>{
  const {summarize,receipts}=fixture();
  const [group]=summarize();
  assert.equal(group.basis,'ACTION_ONLY');
  assert.equal(group.familyCount,2);
  assert.equal(group.reason,'REVIEW');
  assert.equal(group.state,'PENDING');
  assert.doesNotMatch(JSON.stringify(group), /K-|study-|Run-|W6|RESULT|independentQC|author/);
  receipts.delete('b');
  assert.equal(summarize()[0].familyCount,1);
  receipts.get('a')!.independent=false;
  assert.deepEqual(summarize(),[]);
});

test('before opening cases require operator, exact plugin grant, tenant and all project approvals',()=>{
  const {service,grant,reads}=fixture();
  for (const patch of [{kind:'agent' as const},{pluginIds:[]},{pluginIds:['dm-listing']},{orgId:''},{region:''}])
    assert.throws(()=>service.clinicalPatterns({...principal,...patch},input,grant), /FORBIDDEN/);
  assert.throws(()=>service.clinicalPatterns(principal,input,r=>r.caseId==='b'?{authorized:false}:grant(r)), /FORBIDDEN/);
  const invalid={...input,cases:[{...input.cases[0],state:'ACTIVE'}]};
  assert.throws(()=>service.clinicalPatterns(principal,invalid,grant), /INPUT_INVALID/);
  assert.equal(reads(),0);
  const bad={...input,cases:[{...input.cases[0],projectId:'study-b'}]};
  assert.throws(()=>service.clinicalPatterns(principal,bad,grant), /CASE_NOT_FOUND/);
  assert.throws(()=>service.clinicalPatterns({...principal,region:'CN'},input,grant), /CASE_NOT_FOUND/);
});

test('ignore inactive, withdrawn, derived and stale revisions even if the grant claims active',()=>{
  const {service,grant,summarize,head,revisions,withdrawn}=fixture();
  for(const state of ['CANDIDATE','CONFLICT','SUPERSEDED','REVOKED'] as const) {
    revisions.get('K-a')!.state=state;
    const result=service.clinicalPatterns(principal,input,r=>({...grant(r)!,state:'ACTIVE'}));
    assert.equal(result[0].caseCount,1);
  }
  revisions.get('K-a')!.state='ACTIVE';
  head.set('K-a',{...revisions.get('K-a')!,revision:2});
  assert.equal(summarize()[0].caseCount,1);
  withdrawn.add('K-b');
  assert.deepEqual(summarize(),[]);
  withdrawn.clear();
  revisions.get('K-b')!.derivedFrom='parent';
  assert.deepEqual(summarize(),[]);
});

test('wrong proposal, case digest, approval revision, knowledge digest and self-review are rejected',()=>{
  for(const change of [{knowledgeId:'K-b'},{caseId:'b'},{revision:2},{sourceDigest:digest('changed')},
    {contentDigest:digest('wrong')},{reviewerId:'author'}]) {
    const {summarize,receipts}=fixture();
    Object.assign(receipts.get('a')!,change);
    assert.throws(summarize,/EVIDENCE_MISMATCH/);
  }
  const {summarize,cases}=fixture();
  cases.get('a')!.proposal!.sourceCaseId='b';
  assert.throws(summarize,/EVIDENCE_MISMATCH/);
});

test('excluded holdout family cannot be reintroduced through another project',()=>{
  const {service,grant}=fixture();
  const result=service.clinicalPatterns(principal,input,r=>({
    ...grant(r)!,familyId:'family-a',use:r.caseId==='b'?'HOLDOUT':'LEARNING',
  }));
  assert.deepEqual(result,[]);
});

test('learning switch and revocation watermark block aggregation before data reads',()=>{
  const {summarize,store,reads}=fixture();
  store.flags=()=>({value:'DISABLED'});
  assert.throws(summarize,/LEARNING_DISABLED/);
  store.flags=()=>undefined;
  store.regionRevocationState=()=>({revocations:1,floor:1,enrolled:true});
  assert.throws(summarize,/REGION_WATERMARK_UNTRUSTED/);
  assert.equal(reads(),0);
});

const concepts = {
  dictionaryId: 'SYN-SDTM', dictionaryVersion: '2026.12', baselineClass: 'LAB-CORE-2',
  visit: 'WEEK-6', form: 'CHEMISTRY', field: 'ANALYTE-SERUM', condition: 'AT-PLANNED-VISIT',
};

function productionFixture(t: import('node:test').TestContext) {
  const old = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => { if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old; });
  const f = fixture();
  const caseB = f.cases.get('b')!;
  Object.assign(caseB.sourceEvent.semantics!.clinical!, {
    visit: 'SRC-VISIT', form: 'SRC-PAGE', field: 'SRC-FIELD', condition: 'SRC-COND', baseline: 'V3',
  });
  const maps = new Map<string, import('../src/learning/clinical-patterns.js').ClinicalMappingApproval>();
  const approve = (id:string, changes:Partial<typeof concepts> = {}, from = 1, until = Date.UTC(2099,0,1)) => {
    const row = f.cases.get(id)!;
    const review = f.receipts.get(id)!;
    review.sourceDigest = digest(row.sourceEvent);
    const terms = {...concepts,...changes};
    const bindingDigest = digest(['clinical-mapping-v1', tenant.orgId, tenant.region, pluginId, row.projectId,
      id, 'F-' + id, review.knowledgeId, review.revision, review.sourceDigest, review.contentDigest,
      review.reviewerId, from, until, terms]);
    maps.set(id, {state:'APPROVED', notBeforeMs:from, expiresAtMs:until, concepts:terms, bindingDigest});
  };
  approve('a');
  approve('b');
  const run = (refs=input.cases) => f.service.clinicalPatterns(principal,{pluginId,cases:refs},r=>({
    authorized:true, familyId:'F-'+r.caseId, original:true,
    use:'LEARNING',
    review:{...f.receipts.get(r.caseId)!,mapping:maps.get(r.caseId)},
  }));
  return {...f,run,approve,maps};
}

test('production groups only approved equivalent concepts across local OIDs; summaries stay opaque', t=>{
  const {run,cases,approve,withdrawn} = productionFixture(t);
  const groups = run([...input.cases,input.cases[1]]);
  assert.equal(groups.length,1);
  assert.equal(groups[0].basis,'MAPPED_CONCEPTS');
  assert.equal(groups[0].reason,'REVIEW');
  assert.equal(groups[0].state,'PENDING');
  assert.equal(groups[0].familyCount,2);
  assert.equal(groups[0].caseCount,2);
  assert.doesNotMatch(JSON.stringify(groups),/study-|SRC-|W6|SYN-SDTM|CHEMISTRY|WEEK-6|ANALYTE|LAB-CORE|independentQC/);
  Object.assign(cases.get('b')!.sourceEvent.semantics!.clinical!,{after:'CONDITIONAL'});
  approve('b');
  assert.equal(run()[0].reason,'CONFLICT');
  withdrawn.add('K-b');
  assert.equal(run()[0].reason,'SINGLE_FAMILY');
});

test('production keeps every different concept, compatible baseline class and terminology version separate',t=>{
  const {run,approve} = productionFixture(t);
  for (const key of Object.keys(concepts)) {
    approve('b',{[key]:'ALT-CODE'});
    const groups = run();
    assert.equal(groups.length,2,key);
    assert.ok(groups.every(g=>g.reason==='SINGLE_FAMILY' && g.caseCount===1 && g.familyCount===1),key);
  }
});

test('missing, unapproved, future, expired and unknown mappings cannot support production recommendations',t=>{
  const {run,approve,maps,summarize} = productionFixture(t);
  assert.deepEqual(summarize(),[]);
  maps.delete('b');
  assert.equal(run()[0].reason,'SINGLE_FAMILY');
  approve('b');
  maps.get('b')!.state='REVOKED';
  assert.equal(run()[0].reason,'SINGLE_FAMILY');
  approve('b',{},1,2);
  assert.equal(run()[0].reason,'SINGLE_FAMILY');
  approve('b',{},Date.UTC(2098,0,1));
  assert.equal(run()[0].reason,'SINGLE_FAMILY');
  for (const value of ['UNKNOWN','NA','ANY','*','UNMAPPED','']) {
    approve('b',{field:value});
    assert.throws(()=>run(),/EVIDENCE_MISMATCH/);
  }
});

test('production mappings bind to the source, project, revision, reviewer, concepts and validity interval',t=>{
  const {run,approve,maps,service,grant,receipts,cases} = productionFixture(t);
  maps.set('b',maps.get('a')!);
  assert.throws(()=>run(),/EVIDENCE_MISMATCH/);
  approve('b');
  maps.get('b')!.concepts.field='REPLACEMENT';
  assert.throws(()=>run(),/EVIDENCE_MISMATCH/);
  approve('b');
  maps.get('b')!.expiresAtMs++;
  assert.throws(()=>run(),/EVIDENCE_MISMATCH/);
  approve('b');
  receipts.get('b')!.reviewerId='other-reviewer';
  assert.throws(()=>run(),/EVIDENCE_MISMATCH/);
  approve('b');
  Object.assign(cases.get('b')!.sourceEvent.semantics!.clinical!,{condition:'OTHER'});
  receipts.get('b')!.sourceDigest = digest(cases.get('b')!.sourceEvent);
  assert.throws(()=>run(),/EVIDENCE_MISMATCH/);
  const forged = {pluginId,cases:[{...input.cases[0],mapping:maps.get('a')}]};
  assert.throws(()=>service.clinicalPatterns(principal,forged,grant),/INPUT_INVALID/);
});

test('one held-out reference excludes all revisions even on a repeated cached record',t=>{
  const {service,receipts,maps} = productionFixture(t);
  for(const index of [0,1]) {
    let current=0;
    const repeated = {pluginId,cases:[input.cases[0],input.cases[0]]};
    assert.deepEqual(service.clinicalPatterns(principal,repeated,r=>({
      authorized:true, original:true, familyId:'F-a', use:current++===index?'HOLDOUT':'LEARNING',
      review:{...receipts.get(r.caseId)!,mapping:maps.get(r.caseId)},
    })),[]);
  }
});
