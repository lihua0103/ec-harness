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
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };
const marker = 'SYNTHETIC_SENSITIVE_MARKER_778899';
const input = () => ({ schemaVersion: 1, idempotencyKey: randomUUID(), abstraction: { applicability: ['Synthetic strings'], method: 'Trim whitespace', validationStrategy: 'Compare trimmed synthetic strings', limitations: ['Not a semantic validator'], syntheticCases: [{input: ' a ', expected: 'a'}], version: '1.0.0' } });
function fixture(t, checker, hygiene) {
  const root = mkdtempSync(join(tmpdir(), 'safe-knowledge-'));
  const service = new KnowledgeService(join(root, 'db.sqlite'), { safetyChecker: checker, ...(hygiene !== undefined ? { hygieneChecker: hygiene } : {}) });
  t.after(() => { service.close(); rmSync(root, {recursive:true, force:true}); });
  return { service, root };
}
const openCase = (service) => service.learningCaseOpen(
  {...context, projectId:'proj-a'},
  {sourceEvent:{eventId:'run-1',contributor:'platform-control',projectionVersion:'1',kind:'run.failed',runId:'run-1'},hypothesisKey:'PENDING_ANALYSIS'},
).case.caseId;
test('ADR-0005 hygiene: unavailable/rejecting/throwing/async checker fails closed, unknown fields leave no raw marker', t => {
  const ctx = {...context, projectId:'proj-a'};
  for (const hygiene of [null, () => 'REJECT', () => { throw Error(marker); }, () => ({decision:'UNKNOWN',hits:{}}), () => Promise.reject(Error(marker))]) {
    const {service,root} = fixture(t, () => 'ALLOW', hygiene);
    const caseId = openCase(service);
    const payload = input(); payload.abstraction.method = marker;
    const result = service.captureSafeAbstract(ctx, {...payload, sourceCaseId: caseId});
    assert.ok(['UNAVAILABLE','NO_OUTPUT'].includes(result.status));
    const bad = service.captureSafeAbstract(ctx, {...payload, sourceCaseId: caseId, note: marker});
    assert.equal(bad.status,'NO_OUTPUT');
    for (const file of readdirSync(root)) assert.equal(readFileSync(join(root,file)).includes(Buffer.from(marker)), false);
  }
});
test('L01 legacy imports, personal draft, projection and corpus cannot bypass safe boundary', t => {
  const {service,root} = fixture(t, () => 'ALLOW');
  const principal = {actorId:'synthetic', ...context};
  // 标识形态通道（投影投递/个案打开）只接受受限标识：含空白/路径分隔符的敏感串直接拒、不落任何字节。
  const unusable = `${marker} /path`;
  for (const action of [
    () => service.personalDraftCreate(principal,{title:marker,body:marker}),
    () => service.importSeeds('synthetic','1',[{knowledgeId:'synthetic.legacy',title:marker}]),
    () => service.ingestDocument('synthetic.txt',marker),
    () => service.capture({...context,projectId:marker}, {title:marker}),
    () => service.captureFromProjection({...context,projectId:unusable},{event:{eventId:unusable,runId:unusable,contributor:'synthetic',projectionVersion:'1',kind:'run.failed'}}),
    () => service.learningCaseOpen(context,{sourceEvent:{eventId:unusable,runId:unusable,kind:'run.failed'},hypothesisKey:unusable}),
  ]) assert.throws(action,/KNOWLEDGE_|LEARNING_CASE_SOURCE_INVALID/);
  // 投影通道不再吃 draft：带 draft 的投递显式拒绝（候选只能经 captureSafeAbstract + sourceCaseId）。
  assert.throws(
    () => service.captureFromProjection({...context,projectId:'proj-a'},{event:{eventId:'run-1',runId:'run-1',contributor:'synthetic',projectionVersion:'1',kind:'run.failed'},draft:{title:marker}}),
    /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
  );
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
  const seed = {knowledgeId:'synthetic.trim', topics:[], cardMeta:null, abstraction:approved};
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
  const seed = {knowledgeId:'synthetic.trim',topics:[],cardMeta:null,abstraction:input().abstraction};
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
test('ADR-0005：capture_safe 工具要求来源个案，卫生检查拒绝敏感内容，候选止于 CANDIDATE 且可激活/撤回', async t => {
  const root = mkdtempSync(join(tmpdir(), 'safe-cordis-'));
  const payload = input();
  const catalogue = [structuredClone(payload.abstraction)];
  const checker = createApprovedAbstractionChecker(catalogue);
  // The installed provider snapshots its reviewed catalogue, not caller-owned mutable metadata.
  catalogue[0].method = marker;
  const provided = new Map([['clinicalKnowledgeSafetyChecker', checker]]);
  const tools = new Map(), cleanup = [];
  const scope = {...context, projectId:'synthetic-proj'};
  apply({ get: name => provided.get(name), provide: (name,value) => provided.set(name,value),
    tools: {register: tool => tools.set(tool.name,tool)}, effect: fn => cleanup.push(fn()) },
    {storePath:join(root,'db.sqlite'),scopes:[{pluginId:scope.pluginId,orgId:scope.orgId,region:scope.region,projectIds:[scope.projectId],locale:'en-US'}]});
  const service = provided.get('clinicalKnowledge');
  t.after(() => {cleanup.forEach(fn=>fn());rmSync(root,{recursive:true,force:true});});
  // 候选必须从 PENDING 学习个案提案（ADR-0005 D3）：先经控制面投影同款事件开案。
  const opened = service.learningCaseOpen(scope, {
    sourceEvent:{eventId:'run-1',contributor:'platform-control',projectionVersion:'1',kind:'run.failed',runId:'run-1'},
    hypothesisKey:'PENDING_ANALYSIS',
  });
  const caseId = opened.case.caseId;
  const capture = async (value, source) =>
    JSON.parse(await tools.get('platform_knowledge_capture_safe').execute(
      {pluginId:scope.pluginId, projectId:scope.projectId,
       ...(source !== undefined ? {sourceCaseId:source} : {}), inputJson:JSON.stringify(value)}, {}));
  // 缺 sourceCaseId：工具参数校验层直接拒绝（schema required），不落任何候选。
  await assert.rejects(() => capture(payload), /INVALID_ARGS|sourceCaseId/);
  // 卫生命中（本地路径）：NO_OUTPUT + HYGIENE_REJECTED，只回类别计数，不带原文。
  const dirty = JSON.parse(JSON.stringify(payload));
  dirty.abstraction.method = 'Open C:\\Users\\x\\notes.txt then trim';
  const rejected = await capture(dirty, caseId);
  assert.equal(rejected.status, 'NO_OUTPUT');
  assert.equal(rejected.code, 'HYGIENE_REJECTED');
  assert.equal(rejected.hits.LOCAL_PATH >= 1, true);
  assert.equal(JSON.stringify(rejected).includes('C:\\\\Users'), false, '响应不含命中原文');
  // 干净抽象从个案提案 → DELIVERED，个案推进 PROPOSED（回写提案人/修订）。
  const captured = await capture(payload, caseId);
  assert.equal(captured.status,'DELIVERED');
  const proposed = service.learningCaseVisible(scope, caseId);
  assert.equal(proposed.status,'PROPOSED');
  assert.equal(proposed.proposal.knowledgeId, captured.knowledgeId);
  assert.equal(proposed.proposal.revision, captured.revision);
  assert.ok(proposed.proposal.proposedAt);
  assert.ok(proposed.proposal.proposedBy);
  // 个案已提案：干净重放同幂等键 → 原回执 duplicate；换内容 → 冲突。
  const replay = await capture(payload, caseId);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.knowledgeId, captured.knowledgeId);
  const conflict = await capture({...payload, abstraction:{...payload.abstraction, method:'Trim synthetic text'}}, caseId);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error, 'LEARNING_CASE_ALREADY_PROPOSED');
  // 个案不是知识：索引仍为空（候选尚未激活）。
  assert.equal(service.search(scope).total,0);
  const record = service.get(scope,captured.knowledgeId);
  assert.equal(record.state,'CANDIDATE');
  const cases = [
    {id:'positive',group:'positive',input:' a ',expected:'a'},
    {id:'negative',group:'negative',input:'a b',expected:'a b'},
    {id:'boundary',group:'boundary',input:' ',expected:''},
  ];
  service.registerValidator(scope.pluginId, {
    id:'synthetic-trim',version:'1',knowledgeIds:[record.knowledgeId],cases,
    coverage:[{knowledgeId:record.knowledgeId,candidateDigest:record.contentDigest,claims:record.claims,
      evidence:[{suiteId:'synthetic-trim',suiteVersion:'1',caseIds:cases.map(c=>c.id)}]}],
    execute: (_record, c) => c.input.trim(),
  });
  await service.validate(scope,record.knowledgeId,record.revision,'synthetic-trim',
    {actorId:'synthetic-validator',kind:'validator',pluginId:scope.pluginId,orgId:scope.orgId,region:scope.region});
  assert.equal(service.get(scope,record.knowledgeId).state,'ACTIVE');
  assert.equal(service.search(scope).total,1);
  service.setState(scope,record.knowledgeId,record.revision,'REVOKED','Synthetic withdrawal');
  assert.equal(service.get(scope,record.knowledgeId).state,'REVOKED');
  assert.equal(service.search(scope).total,0);
  // 落盘核对：敏感 marker 与卫生命中原文都不在任何文件里。
  const raw = 'C:\\Users\\x\\notes.txt';
  for (const file of readdirSync(root)) {
    const bytes = readFileSync(join(root,file));
    assert.equal(bytes.includes(Buffer.from(marker)),false);
    assert.equal(bytes.includes(Buffer.from(raw)),false);
  }
});
test('ADR-0005：来源个案上的候选是 CANDIDATE，幂等持久且原子；卫生检查默认启用', t => {
  const {service,root} = fixture(t, () => 'ALLOW');
  const ctx = {...context, projectId:'synthetic-proj'};
  const sourceEvent = (eventId) => ({eventId,contributor:'platform-control',projectionVersion:'1',kind:'run.failed',runId:eventId});
  const opened = service.learningCaseOpen(ctx,{sourceEvent:sourceEvent('run-1'),hypothesisKey:'PENDING_ANALYSIS'});
  const caseId = opened.case.caseId;
  const payload = {...input(), sourceCaseId: caseId};
  const first = service.captureSafeAbstract(ctx,payload);
  assert.equal(first.status,'DELIVERED');
  assert.equal(service.get(ctx,first.knowledgeId).state,'CANDIDATE');
  // 个案推进 PROPOSED 并回写提案回执（ADR-0005 D3/D4）。
  const proposed = service.learningCaseVisible(ctx,caseId);
  assert.equal(proposed.status,'PROPOSED');
  assert.equal(proposed.proposal.knowledgeId,first.knowledgeId);
  assert.equal(proposed.proposal.revision,first.revision);
  assert.ok(proposed.proposal.proposedAt);
  // 已提案个案：同幂等键重放 → 原回执 duplicate；换内容 → 冲突（不用最后写入覆盖）。
  assert.deepEqual(service.captureSafeAbstract(ctx,payload),{...first,duplicate:true});
  assert.throws(
    () => service.captureSafeAbstract(ctx,{...payload,abstraction:{...payload.abstraction,method:'changed'}}),
    /LEARNING_CASE_ALREADY_PROPOSED/,
  );
  // 缺 sourceCaseId / 个案不可见 / 缺 projectId 的显式失败。
  assert.throws(() => service.captureSafeAbstract(ctx,input()), /KNOWLEDGE_SOURCE_CASE_REQUIRED/);
  assert.throws(() => service.captureSafeAbstract(ctx,{...input(),sourceCaseId:'no-such-case'}), /LEARNING_CASE_NOT_FOUND/);
  assert.throws(() => service.captureSafeAbstract(context,{...input(),sourceCaseId:caseId}), /KNOWLEDGE_EVENT_CONTEXT_REQUIRED/);
  // 原子性：快照写入失败 → RETRY，第二个个案仍 PENDING、无半个候选。
  const opened2 = service.learningCaseOpen(ctx,{sourceEvent:sourceEvent('run-2'),hypothesisKey:'PENDING_ANALYSIS'});
  const db = new DatabaseSync(join(root,'db.sqlite'));
  try {
    db.exec("CREATE TRIGGER reject_safe BEFORE INSERT ON knowledge_snapshots WHEN NEW.id LIKE 'safe-capture:%' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
    assert.equal(service.captureSafeAbstract(ctx,{...input(),sourceCaseId:opened2.case.caseId}).status,'RETRY');
    assert.equal(db.prepare('SELECT count(*) n FROM knowledge_revisions').get().n,1);
    assert.equal(service.learningCaseVisible(ctx,opened2.case.caseId).status,'PENDING');
  } finally {db.close();}
});
