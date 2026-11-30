import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeService } from '../src/service.ts';
import { createApprovedAbstractionChecker } from '../src/index.ts';
import { apply } from '../src/cordis.ts';
const context = { pluginId: 'synthetic', orgId: 'synthetic-org', region: 'test' };
const marker = 'SYNTHETIC_SENSITIVE_MARKER_778899';
const input = () => ({ schemaVersion: 1, idempotencyKey: randomUUID(), abstraction: { applicability: ['Synthetic strings'], method: 'Trim whitespace', validationStrategy: 'Compare trimmed synthetic strings', limitations: ['Not a semantic validator'], syntheticCases: [{input: ' a ', expected: 'a'}], version: '1.0.0' } });
function fixture(t, checker) {
  const root = mkdtempSync(join(tmpdir(), 'safe-knowledge-'));
  const service = new KnowledgeService(join(root, 'db.sqlite'), { safetyChecker: checker });
  t.after(() => { service.close(); rmSync(root, {recursive:true, force:true}); });
  return { service, root };
}
test('L01 default unavailable, checker rejection/exception, unknown fields leave no raw marker', t => {
  for (const checker of [undefined, () => 'REJECT', () => { throw Error(marker); }, () => 'UNKNOWN', () => Promise.reject(Error(marker))]) {
    const {service,root} = fixture(t, checker);
    const payload = input(); payload.abstraction.method = marker;
    const result = service.captureSafeAbstract(context, payload);
    assert.ok(['UNAVAILABLE','NO_OUTPUT'].includes(result.status));
    const bad = service.captureSafeAbstract(context, {...payload, note: marker});
    assert.equal(bad.status,'NO_OUTPUT');
    for (const file of readdirSync(root)) assert.equal(readFileSync(join(root,file)).includes(Buffer.from(marker)), false);
  }
});
test('L01 legacy imports, personal draft, projection and corpus cannot bypass safe boundary', t => {
  const {service,root} = fixture(t, () => 'ALLOW');
  const principal = {actorId:'synthetic', ...context};
  for (const action of [
    () => service.personalDraftCreate(principal,{title:marker,body:marker}),
    () => service.importSeeds('synthetic','1',[{knowledgeId:'synthetic.legacy',title:marker}]),
    () => service.ingestDocument('synthetic.txt',marker),
    () => service.capture({...context,projectId:marker}, {title:marker}),
    () => service.captureFromProjection({...context,projectId:marker},{event:{eventId:marker,runId:marker,contributor:'synthetic',projectionVersion:'1',kind:'run.failed'}}),
    () => service.learningCaseOpen(context,{sourceEvent:{eventId:marker,runId:marker,kind:'run.failed'},hypothesisKey:marker}),
  ]) assert.throws(action,/KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/);
  for (const file of readdirSync(root)) assert.equal(readFileSync(join(root,file)).includes(Buffer.from(marker)),false);
});
test('L01 restricted seeds import, replay, upgrade and preserve checked dynamic edits', t => {
  const approved = input().abstraction;
  // Installed independent catalogue contains all reviewed revisions before any request.
  const checker = createApprovedAbstractionChecker([approved,
    {...approved,method:'Trim synthetic text'},
    {...approved,method:'Checked dynamic trim'},
    {...approved,method:'Seed update after dynamic edit'}]);
  const {service} = fixture(t, checker);
  const seed = {knowledgeId:'synthetic.trim', topics:[], abstraction:approved};
  assert.equal(service.importSeeds('synthetic','1',[seed]).imported,1);
  assert.equal(service.importSeeds('synthetic','1',[seed]).imported,0);
  const record = service.get({pluginId:'synthetic'}, seed.knowledgeId);
  assert.equal(record.state,'CANDIDATE');
  assert.equal(record.method,approved.method);
  assert.equal(service.importSeeds('synthetic','2',[seed]).revised,0);
  const revised = {...approved,method:'Trim synthetic text'};
  approved.method = revised.method;
  assert.equal(service.importSeeds('synthetic','3',[{...seed,abstraction:revised}]).revised,1);
  approved.method = 'Checked dynamic trim';
  service.capture({pluginId:'synthetic'}, {...seed,abstraction:approved},2);
  approved.method = 'Seed update after dynamic edit';
  const result = service.importSeeds('synthetic','4',[{...seed,abstraction:approved}]);
  assert.equal(result.conflicts[0].reason,'DYNAMICALLY_REVISED');
  assert.equal(service.get({pluginId:'synthetic'},seed.knowledgeId).method,'Checked dynamic trim');
});
test('L01 missing or rejecting seed checker fails before batch persistence', t => {
  const seed = {knowledgeId:'synthetic.trim',topics:[],abstraction:input().abstraction};
  for (const checker of [undefined, () => 'REJECT', () => {throw Error(marker);}]) {
    const {service,root} = fixture(t,checker);
    assert.throws(() => service.importSeeds('synthetic','1',[seed]), /KNOWLEDGE_SAFETY_(UNAVAILABLE|REJECTED)/);
    assert.equal(service.search({pluginId:'synthetic'},{states:['CANDIDATE']}).total,0);
    for (const file of readdirSync(root)) assert.equal(readFileSync(join(root,file)).includes(Buffer.from(marker)),false);
  }
  const {service} = fixture(t, () => 'ALLOW');
  assert.throws(() => service.importSeeds('synthetic','1',[seed,{...seed,knowledgeId:'synthetic.bad',sources:[marker]}]), /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/);
  assert.equal(service.search({pluginId:'synthetic'},{states:['CANDIDATE']}).total,0);
});
test('L01 installed catalogue and Cordis capture allow synthetic validation, activation and withdrawal', async t => {
  const root = mkdtempSync(join(tmpdir(), 'safe-cordis-'));
  const payload = input();
  const catalogue = [structuredClone(payload.abstraction)];
  const checker = createApprovedAbstractionChecker(catalogue);
  // The installed provider snapshots its reviewed catalogue, not caller-owned mutable metadata.
  catalogue[0].method = marker;
  const provided = new Map([['clinicalKnowledgeSafetyChecker', checker]]);
  const tools = new Map(), cleanup = [];
  apply({ get: name => provided.get(name), provide: (name,value) => provided.set(name,value),
    tools: {register: tool => tools.set(tool.name,tool)}, effect: fn => cleanup.push(fn()) },
    {storePath:join(root,'db.sqlite'),scopes:[{...context,locale:'en-US'}]});
  const service = provided.get('clinicalKnowledge');
  t.after(() => {cleanup.forEach(fn=>fn());rmSync(root,{recursive:true,force:true});});
  const capture = async value => JSON.parse(await tools.get('platform_knowledge_capture_safe').execute({pluginId:context.pluginId,inputJson:JSON.stringify(value)},{}));
  assert.equal((await capture({...payload,abstraction:{...payload.abstraction,method:marker}})).status,'NO_OUTPUT');
  const captured = await capture(payload);
  assert.equal(captured.status,'DELIVERED');
  assert.equal(service.search(context).total,0);
  assert.equal((await capture(payload)).duplicate,true);
  const record = service.get(context,captured.knowledgeId);
  const cases = [
    {id:'positive',group:'positive',input:' a ',expected:'a'},
    {id:'negative',group:'negative',input:'a b',expected:'a b'},
    {id:'boundary',group:'boundary',input:' ',expected:''},
  ];
  service.registerValidator(context.pluginId, {
    id:'synthetic-trim',version:'1',knowledgeIds:[record.knowledgeId],cases,
    coverage:[{knowledgeId:record.knowledgeId,candidateDigest:record.contentDigest,claims:record.claims,
      evidence:[{suiteId:'synthetic-trim',suiteVersion:'1',caseIds:cases.map(c=>c.id)}]}],
    execute: (_record, c) => c.input.trim(),
  });
  await service.validate(context,record.knowledgeId,record.revision,'synthetic-trim', {actorId:'synthetic-validator',kind:'validator',...context});
  assert.equal(service.get(context,record.knowledgeId).state,'ACTIVE');
  assert.equal(service.search(context).total,1);
  service.setState(context,record.knowledgeId,record.revision,'REVOKED','Synthetic withdrawal');
  assert.equal(service.get(context,record.knowledgeId).state,'REVOKED');
  assert.equal(service.search(context).total,0);
});
test('L01 checked abstraction is candidate, durable idempotent and atomic', t => {
  const {service,root} = fixture(t, () => 'ALLOW'); const payload = input();
  const first = service.captureSafeAbstract(context,payload);
  assert.equal(first.status,'DELIVERED');
  assert.equal(service.get(context,first.knowledgeId).state,'CANDIDATE');
  assert.deepEqual(service.captureSafeAbstract(context,payload),{...first,duplicate:true});
  assert.equal(service.captureSafeAbstract(context,{...payload,abstraction:{...payload.abstraction,method:'changed'}}).status,'NO_OUTPUT');
  const db = new DatabaseSync(join(root,'db.sqlite'));
  try {
    db.exec("CREATE TRIGGER reject_safe BEFORE INSERT ON knowledge_snapshots WHEN NEW.id LIKE 'safe-capture:%' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
    assert.equal(service.captureSafeAbstract(context,input()).status,'RETRY');
    assert.equal(db.prepare('SELECT count(*) n FROM knowledge_revisions').get().n,1);
  } finally {db.close();}
});
