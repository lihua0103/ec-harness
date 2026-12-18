import test from 'node:test';
import assert from 'node:assert/strict';
import type { ClinicalCorrection, LearningCaseRecord } from '../src/learning.js';
import {
  clinicalReviewWindow, summarizeClinicalPatterns, type ClinicalPatternEvidence,
} from '../src/learning/clinical-patterns.js';

function example(id: string, patch: Partial<ClinicalCorrection> = {}): LearningCaseRecord {
  const runId = 'run-' + id;
  const clinical: ClinicalCorrection = {
    roleId: 'clinical.dm', scenario: 'dvp.produce', edc: 'RAVE1', baseline: 'SYN-BASELINE', visit: 'SYN-VISIT',
    form: 'SYN-FORM', field: 'SYN-FIELD', condition: 'SYN-CONDITION', before: 'OPTIONAL', after: 'REQUIRED',
    reasonCode: 'PROTOCOL', ...patch,
  };
  return {
    caseId: id, orgId: 'ORG1', region: 'CN', pluginId: 'dm-dvp', projectId: 'study-' + id,
    sourceEvent: {
      contributor: 'platform-control', projectionVersion: 'l01-case/1', kind: 'revision.manual_edited',
      eventId: `revision:${runId}:correction:C-${id}`, runId, payloadVersion: 2, artifactDigest: 'a'.repeat(64),
      semantics: {
        note: clinical.reasonCode, clinical,
        evidence: { runId, correctionId: 'C-' + id, artifactDigest: 'a'.repeat(64), artifactRef: 'c'.repeat(64) },
      },
    },
    hypothesisKey: 'CORRECTION', status: 'PROPOSED', createdAt: '2026-12-17', updatedAt: '2026-12-17',
    proposal: {
      sourceCaseId: id, knowledgeId: 'know-' + id, revision: 3, proposedBy: 'private-actor',
      proposedAt: '2026-12-17', syntheticCases: [{ input: 'private-input', expected: 'private-answer' }],
    },
  };
}
const proof = (row: LearningCaseRecord): Extract<ClinicalPatternEvidence, {authorized: true}> => ({
  authorized: true, caseId: row.caseId, knowledgeId: row.proposal!.knowledgeId, revision: row.proposal!.revision,
  independent: true, state: 'ACTIVE', familyId: 'family-' + row.projectId, original: true, use: 'LEARNING',
});

test('Cordis window strips notes, proposals, labels, all raw locations and answers', () => {
  const old = example('old');
  const row = {...example('a'), projectId: old.projectId, category:'private-text'};
  old.sourceEvent.semantics = { note:'private-note', evidence:{runId:old.sourceEvent.runId} };
  const out = clinicalReviewWindow([old, row]);
  assert.doesNotMatch(JSON.stringify(out), /private-|SYN-|corr-|RAVE1|ORG1/);
  assert.equal(out.cases[0].sourceEvent.runId,old.sourceEvent.runId);
  assert.equal(out.cases[0].clinical,undefined);
  assert.equal(out.cases[1].clinical?.after,'REQUIRED');
  assert.equal(out.cases[1].clinical?.roleId,'clinical.dm');
  assert.match(out.cases[1].clinical!.locationDigest,/^[0-9a-f]{64}$/);
  assert.equal(out.conflictScope,'RETURNED_CASES_ONLY');
});

test('different roles disagreeing on the same clinical location both require review', () => {
  const first=example('a');
  const second={...example('b',{roleId:'clinical.dbd',after:'CONDITIONAL'}),projectId:first.projectId};
  const cases=clinicalReviewWindow([first,second]).cases;
  assert.ok(cases.every(x=>x.clinical?.conflict===true));
  assert.equal(cases[0].clinical?.advice,cases[1].clinical?.advice);
  assert.equal(second.status,'PROPOSED');
  for(const key of ['visit','form','field','baseline','condition','edc','scenario']) {
    const other={...example('c',{after:'CONDITIONAL',[key]: key==='scenario'?'dvp.revise':'DIFFERENT'}),projectId:first.projectId};
    assert.ok(clinicalReviewWindow([first,other]).cases.every(x=>x.clinical?.conflict===false));
  }
  assert.throws(()=>clinicalReviewWindow([first,example('b')]),/SCOPE_MISMATCH/);
});

test('malformed metadata cannot appear as a trusted cue', () => {
  assert.throws(()=>clinicalReviewWindow([example('a',{after:'private-text'})]),/SOURCE_INVALID/);
  assert.throws(()=>clinicalReviewWindow([{...example('a'),pluginId:'dm-listing'}]),/SOURCE_INVALID/);
});

test('one correction and repeated hypotheses count once, related projects count as one family', () => {
  const a=example('a'),b=example('b');
  const anotherHypothesis={...a,caseId:'also',hypothesisKey:'OTHER',proposal:{...a.proposal!,sourceCaseId:'also'}};
  const results=summarizeClinicalPatterns([a,b,a,anotherHypothesis],row=>({...proof(row),familyId:'same'}));
  assert.equal(results.length,1);
  assert.equal(results[0].caseCount,2);
  assert.equal(results[0].familyCount,1);
  assert.equal(results[0].reason,'SINGLE_FAMILY');
  assert.equal(results[0].state,'PENDING');
  assert.doesNotMatch(JSON.stringify(results),/study-|private-|know-|family-|SYN-|RAVE1|ORG1|evt-|corr-/);
  assert.equal(summarizeClinicalPatterns([a,b],proof)[0].reason,'REVIEW');
});

test('counterexamples are retained even when frequency favors the proposed rule', () => {
  const a=example('a'),b=example('b'),c=example('c',{after:'CONDITIONAL'});
  const results=summarizeClinicalPatterns([a,b,c],proof);
  assert.deepEqual(results,summarizeClinicalPatterns([c,b,a],proof));
  assert.equal(results[0].reason,'CONFLICT');
  assert.deepEqual(results[0].outcomes.map(x=>x.familyCount),[1,2]);
  for(const patch of [{roleId:'clinical.stats'},{scenario:'dvp.revise'},{edc:'OTHER'}])
    assert.equal(summarizeClinicalPatterns([a,example('d',patch)],proof).length,2);
});

test('unauthorized, cross-tenant, stale, unverified and transferred samples fail closed', () => {
  const row=example('a');
  assert.throws(()=>summarizeClinicalPatterns([row],()=>undefined),/FORBIDDEN/);
  assert.throws(()=>summarizeClinicalPatterns([row],()=>({authorized:false})),/FORBIDDEN/);
  for (const patch of [{orgId:'ORG2'},{region:'EU'}])
    assert.throws(()=>summarizeClinicalPatterns([row,{...example('b'),...patch}],proof),/SCOPE_MISMATCH/);
  assert.throws(()=>summarizeClinicalPatterns([row],r=>({...proof(r),revision:2})),/EVIDENCE_MISMATCH/);
  assert.deepEqual(summarizeClinicalPatterns([{...row,status:'PENDING'}],proof),[]);
  for (const patch of [{state:'REVOKED' as const},{independent:false},{original:false},{use:'EXCLUDED' as const}])
    assert.deepEqual(summarizeClinicalPatterns([row],r=>({...proof(r),...patch})),[]);
});

test('holdout family exclusion is independent of input order', () => {
  const sample=example('a'), heldout=example('b');
  for(const rows of [[sample,heldout],[heldout,sample]]) {
    const out=summarizeClinicalPatterns(rows,r=>({...proof(r),familyId:'same',use:r===heldout?'HOLDOUT':'LEARNING'}));
    assert.deepEqual(out,[]);
  }
});

test('unreliable lineage and inconsistent event replays are blocked', () => {
  const a=example('a');
  const b={...example('b'),projectId:a.projectId};
  assert.throws(()=>summarizeClinicalPatterns([a,b],r=>({...proof(r),familyId:r.caseId})),/LINEAGE_INVALID/);
  assert.throws(()=>summarizeClinicalPatterns([a],r=>({...proof(r),familyId:'UNKNOWN'})),/LINEAGE_INVALID/);
  assert.throws(()=>summarizeClinicalPatterns([a,example('a',{after:'CONDITIONAL'})],proof),/DUPLICATE_MISMATCH/);
});
