import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { KnowledgeService } from '../src/service.ts';
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';

test('L01 catalogue release rollback, withdrawn-target rejection and restart without checker', async t => {
  const root = mkdtempSync(join(tmpdir(), 'safe-lifecycle-'));
  const path = join(root, 'db.sqlite');
  let service = new KnowledgeService(path, {safetyChecker:receiptChecker});
  t.after(() => {service.close();rmSync(root,{recursive:true,force:true});});
  const context = {pluginId:'demo',orgId:'synthetic-org',region:'test'};
  const operator = {...context,actorId:'synthetic-operator',kind:'operator'};
  const validator = {...context,actorId:'synthetic-validator',kind:'validator'};
  async function activate(id, version) {
    const record = service.capture(context, receiptSeed(id,version));
    const cases = [
      {id:'pos',group:'positive',input:'alpha',expected:'alpha'},
      {id:'neg',group:'negative',input:'beta',expected:'beta'},
      {id:'boundary',group:'boundary',input:'',expected:''},
    ];
    service.registerValidator('demo',{id,version:'1',knowledgeIds:[id],cases,
      coverage:[{knowledgeId:id,candidateDigest:record.contentDigest,claims:record.claims,
        evidence:[{suiteId:id,suiteVersion:'1',caseIds:cases.map(c=>c.id)}]}],
      execute:(_record,c)=>c.input});
    await service.validate(context,id,record.revision,id,validator);
    assert.equal(service.get(context,id).state,'ACTIVE');
    return {knowledgeId:id,revision:record.revision};
  }
  const first = await activate('synthetic.first',1);
  const second = await activate('synthetic.second',2);
  const a = service.publishRelease(operator,{pluginId:'demo',audience:'synthetic',entries:[first],expectedVersion:0});
  const b = service.publishRelease(operator,{pluginId:'demo',audience:'synthetic',entries:[second],expectedVersion:a.pointer.version});
  const reverted = service.rollbackRelease(operator,{pluginId:'demo',toReleaseId:a.release.releaseId,expectedVersion:b.pointer.version,reason:'Synthetic rollback'});
  assert.equal(reverted.pointer.releaseId,a.release.releaseId);
  assert.throws(()=>service.rollbackRelease(operator,{pluginId:'demo',toReleaseId:b.release.releaseId,expectedVersion:b.pointer.version,reason:'Stale synthetic request'}),/RELEASE_VERSION_STALE/);
  service.withdrawRelease(operator,b.release.releaseId,'Synthetic withdrawal');
  assert.throws(()=>service.rollbackRelease(operator,{pluginId:'demo',toReleaseId:b.release.releaseId,expectedVersion:reverted.pointer.version,reason:'No resurrection'}),/RELEASE_ROLLBACK_TARGET_WITHDRAWN/);
  // Disabling writes through deployment wiring does not disable knowledge reads.
  service.close(); service = new KnowledgeService(path, {hygieneChecker:null});
  const caseCtx = {...context, projectId:'proj-a'};
  const caseId = service.learningCaseOpen(caseCtx,{sourceEvent:{eventId:'run-lc',contributor:'platform-control',projectionVersion:'1',kind:'run.failed',runId:'run-lc'},hypothesisKey:'PENDING_ANALYSIS'}).case.caseId;
  assert.equal(service.captureSafeAbstract(caseCtx,{schemaVersion:1,idempotencyKey:randomUUID(),sourceCaseId:caseId,abstraction:receiptSeed('unused').abstraction}).status,'UNAVAILABLE');
  assert.equal(service.get(context,first.knowledgeId).state,'ACTIVE');
  assert.equal(service.releasePointerInfo(operator,'demo').releaseId,a.release.releaseId);
  // This only proves knowledge reads survive; ordinary task execution belongs to the business domain.
});
