/** 合成 Run / 存储替身，真实 HTTP 路由、学习捕获、出队泵和知识侧解析。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { parseLearningCaseSourceEvent } from '@ec-clinical/platform-knowledge/learning';
import { createWorkbenchServer } from '../src/http.js';
import { parseKnowledgeCaseEvent } from '../src/knowledge-case-payload.js';
import { toLearningCaseSourceEvent } from '../src/learning/case-source-event.js';
import { bindClinicalCorrection } from '../src/learning/clinical-correction.js';
import { createKnowledgeCapture, type KnowledgeCaptureDeps, type KnowledgeCaptureSink } from '../src/learning/knowledge-capture.js';
import { LocalOperatorPolicy, type Principal } from '../src/policy.js';
import { PlatformControlService, type KnowledgeCaptureEvent } from '../src/service.js';
import type { RunRecord } from '../src/store.js';

const annotation = {
  scenario: 'dvp.produce', edc: 'RAVE1', baseline: 'V2', visit: 'W6', form: 'LAB', field: 'RESULT',
  condition: 'SCHEDULED', before: 'OPTIONAL', after: 'REQUIRED', reasonCode: 'PROTOCOL',
};
const run = {
  runId: 'run1', workId: 'work1', inputDigest: '1'.repeat(64),
  knowledge: { pluginId: 'dm-dvp', projectId: 'P1', orgId: 'ORG1', region: 'CN' },
  scenario: { id: annotation.scenario, formation: 'coauthor', match: 'matched' },
  clinicalRoleSelection: { roles: [{ id: 'clinical.dm', version: '2' }] },
} as unknown as RunRecord;
const principal: Principal = { actorId: 'operator1', kind: 'operator', orgId: 'ORG1', region: 'CN' };

function fixture() {
  const queue: KnowledgeCaptureEvent[] = [];
  const audit: unknown[] = [];
  const stored: unknown[][] = [];
  const delivered: unknown[] = [];
  const state = { current: run as RunRecord | undefined, offline: false,
    files: [{name: 'rules.xlsx', digest:'2'.repeat(64), createdAt:'2026-12-17'}] };
  const policy = new LocalOperatorPolicy({ allowedProjects: ['P1'] });
  const sink: KnowledgeCaptureSink = ({event,context}) => {
    delivered.push({context,source:parseLearningCaseSourceEvent(toLearningCaseSourceEvent(event), context.pluginId)});
  };
  const capture = createKnowledgeCapture({
    isClosed: () => false, policy: () => policy, knowledgeScope: () => ({ mode: 'local' }),
    runProjectId: () => 'P1',
    runs: { get: () => state.current },
    knowledgeCaptureSink: () => sink,
    auditWithRedaction: (...args: unknown[]) => audit.push(args),
    authorizeCorrection: (user: Principal, record: RunRecord) => policy.authorize(user,'work.edit', {projectId:record.knowledge?.projectId}),
    store: {
      db: { prepare: () => ({ get: () => state.current, run:(...row:unknown[])=>stored.push(row)}) },
      runGet: () => state.current,
      transaction: (fn:()=>unknown) => {
        const start=[stored.length,audit.length,queue.length];
        try { return fn(); }
        catch (error) {
          [stored.length,audit.length,queue.length]=start;
          throw error;
        }
      },
      artifacts: () => state.files,
      knowledgeOutboxEnqueue: (_:string, __:string, payload: KnowledgeCaptureEvent) => {
        if (state.offline) throw Error('STORAGE_FAILURE');
        queue.push(payload);
      },
      knowledgeOutboxClaim: () => queue.map(payload=>({payload,attempts:1})),
      knowledgeOutboxComplete: () => true,
      knowledgeOutboxRetry: () => true,
    },
  } as unknown as KnowledgeCaptureDeps);
  const service = Object.assign(Object.create(PlatformControlService.prototype), {knowledgeCapture:capture,policy}) as PlatformControlService;
  return {service,capture,queue,audit,stored,delivered,state};
}

test('HTTP 纠正经 outbox 到知识个案，岗位取 Run，人工备注不离开业务表',async t=>{
  const {service,capture,queue,audit,stored,delivered}=fixture();
  const server=createWorkbenchServer({service,authenticate:()=>principal});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close()});
  const address=server.address();
  assert.ok(address && typeof address!=='string');
  const note='synthetic-private-note';
  const post=(fields:object)=>fetch(`http://127.0.0.1:${address.port}/api/runs/run1/corrections`,{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({note,...fields}),
  });
  for (const bad of [{clinical:null},{clinical:{...annotation,roleId:'clinical.dm'}},{roleId:'clinical.dm',clinical:annotation},
    {clinical:{...annotation,scenario:'dvp.revise'}},{clinical:{...annotation,field:'unknown'}},
    {clinical:{...annotation,after:'DUAL_FLAG'}},{clinical:{...annotation,rawValue:'X'}}]) {
    assert.equal((await post(bad)).status,400);
  }
  assert.deepEqual([stored.length,queue.length,audit.length],[0,0,0]);
  const response=await post({clinical:annotation});
  assert.equal(response.status,200,await response.text());
  assert.equal(stored[0][2],note);
  assert.equal(stored[0][3],principal.actorId);
  assert.deepEqual(queue[0].semantics?.clinical,{...annotation,roleId:'clinical.dm'});
  assert.equal(queue[0].semantics?.note,annotation.reasonCode);
  assert.equal(queue[0].semantics?.evidence.correctionId,stored[0][0]);
  assert.equal((await capture.drainKnowledgeCaptureOutbox()).done,1);
  assert.deepEqual(delivered,[{context:run.knowledge, source:toLearningCaseSourceEvent(queue[0])}]);
  assert.ok(!JSON.stringify({audit,queue,delivered}).includes(note));
});

test('角色缺失、歧义、项目或插件不符均拒绝；冻结岗位可消歧',()=>{
  const get=(change:object)=>bindClinicalCorrection({...run,...change},'P1',annotation);
  const clinicalRoleSelection={roles:[{id:'clinical.dm'},{id:'clinical.stats'}]};
  assert.throws(()=>get({clinicalRoleSelection}),/CORRECTION_ROLE_REQUIRED/);
  assert.throws(()=>get({clinicalRoleSelection:undefined}),/CORRECTION_ROLE_REQUIRED/);
  assert.throws(()=>get({knowledge:undefined}),/CORRECTION_BINDING_REQUIRED/);
  assert.throws(()=>get({knowledge:{...run.knowledge,pluginId:'dm-listing'}}),/CORRECTION_INPUT_INVALID/);
  assert.throws(()=>get({knowledge:{...run.knowledge,projectId:'P2'}}),/CORRECTION_PROJECT_MISMATCH/);
  const lens={roleId:'clinical.stats'};
  assert.equal(get({clinicalRoleSelection,roleLensBinding:lens}).roleId,lens.roleId);
  assert.throws(()=>get({roleLensBinding:lens,context:{formation:{roleId:'clinical.dm'}}}),/CORRECTION_ROLE_MISMATCH/);
});

test('知识投递不得修改事件类型、岗位域、事件标识、证据或重新携带备注',()=>{
  const {service,queue}=fixture();
  service.recordHumanCorrection(run.runId,'memo',principal,annotation);
  const e=queue[0], semantics=e.semantics!;
  assert.ok(parseKnowledgeCaseEvent(e));
  for(const change of [{kind:'review.commented'},{eventId:'another'},{projectId:undefined},{payloadVersion:undefined},
    {inputDigest:'a'.repeat(64)},{artifactDigest:undefined},{pluginId:'dm-listing'},
    {semantics:{...semantics,note:'memo'}},{semantics:{...semantics,evidence:{...semantics.evidence,reviewId:'review1'}}},
    {semantics:{...semantics,evidence:{...semantics.evidence,correctionId:undefined}}}]) {
    assert.equal(parseKnowledgeCaseEvent({...e,...change}),undefined);
  }
});

test('租户不符拒绝，写队失败回滚，重放时来源丢失不降级到无范围投递',async()=>{
  const {service,queue,audit,stored,state,delivered,capture}=fixture();
  const record=(user:Principal)=>service.recordHumanCorrection(run.runId,'memo',user,annotation);
  assert.throws(()=>record({...principal,orgId:'OTHER'}),/CORRECTION_SCOPE_ACCESS_DENIED/);
  assert.throws(()=>service.recordHumanCorrection(run.runId,'memo','claimedActor',annotation),/CORRECTION_SCOPE_ACCESS_DENIED/);
  assert.throws(()=>record({...principal,region:undefined}),/CORRECTION_SCOPE_ACCESS_DENIED/);
  state.current={...run,knowledge:{...run.knowledge!,orgId:undefined}};
  assert.throws(()=>record(principal),/CORRECTION_BINDING_REQUIRED/);
  state.current=run;
  state.offline=true;
  assert.throws(()=>record(principal),/STORAGE_FAILURE/);
  assert.deepEqual([stored.length,queue.length,audit.length],[0,0,0]);
  state.offline=false;
  record(principal);
  state.current=undefined;
  assert.equal((await capture.drainKnowledgeCaptureOutbox()).retried,1);
  state.current={...run,knowledge:{...run.knowledge!,projectId:'P2'}};
  assert.equal((await capture.drainKnowledgeCaptureOutbox()).retried,1);
  assert.equal(delivered.length,0);
});

test('旧版纯备注仍支持无知识域的 Run',()=>{
  const {service,queue,stored,state}=fixture();
  state.current={...run,knowledge:undefined};
  service.recordHumanCorrection(run.runId,'legacy note',principal);
  assert.equal(stored[0][2],'legacy note');
  assert.equal(queue.length,0);
});

test('纯备注 HTTP 同样核验 Run 项目与已有的租户边界，拒绝时不留业务记录', async t => {
  const {service, state, queue, stored, audit} = fixture();
  const server = createWorkbenchServer({service, authenticate: () => principal});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  for (const change of [{projectId: 'P2'}, {orgId: 'FOREIGN'}, {region: 'OTHER'}]) {
    state.current = {...run, knowledge: {...run.knowledge!, ...change}};
    const reply: Response = await fetch(`http://127.0.0.1:${address.port}/api/runs/run1/corrections`, {
      method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({note: 'legacy'}),
    });
    assert.equal(reply.status, 403);
  }
  assert.deepEqual([stored.length, queue.length, audit.length], [0, 0, 0]);
  state.current = run;
  service.recordHumanCorrection(run.runId, 'trusted memo', 'internal-actor');
  assert.equal(stored[0][3], 'internal-actor');
});

async function previewFixture(t: import('node:test').TestContext) {
  const f = fixture();
  const user = { ...principal };
  const server = createWorkbenchServer({ service: f.service, authenticate: () => user });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/api/runs/run1/corrections`;
  const post = (body: object, submit = false) => fetch(submit ? url : url + '/preview', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const { before, after, reasonCode, ...scope } = annotation;
  const old = { key: 'L1', scope, action: before };
  const updated = { ...old, action: after };
  const input = { beforeRows: [old], afterRows: [updated], reasonCode };
  return { ...f, post, user, input, old, updated, scope };
}

test('HTTP 预览只读，重映射只返回待澄清原因，逐条确认后才生成学习事件', async t => {
  const { post, input, old, updated, scope, stored, audit, queue, delivered, capture, user } = await previewFixture(t);
  const stable = { ...old, key: 'L3', scope: { ...scope, field: 'UNIT' } };
  const reply = await post({
    ...input,
    beforeRows: [stable, { ...old, key: 'L2', scope: { ...scope, field: 'DATE' } }, old],
    afterRows: [updated, stable, { ...updated, key: 'L2', scope: { ...scope, field: 'TIME' } }],
  });
  assert.equal(reply.status, 200);
  const preview = await reply.json() as { deltas: { clinical?: object }[] };
  assert.deepEqual(preview, { readOnly: true, deltas: [
    { key: 'L1', state: 'REVIEW', clinical: annotation },
    { key: 'L2', state: 'HOLD', reason: 'REMAPPED', changed: ['field'] },
  ] });
  const note = 'test note';
  const commit = { note, clinical: preview.deltas[0].clinical };
  assert.equal((await post({ note, ...preview.deltas[1] }, true)).status, 400);
  assert.equal((await post({ note, clinical: preview.deltas[1] }, true)).status, 400);
  user.region = 'OTHER';
  assert.equal((await post(commit, true)).status, 403);
  assert.deepEqual([stored.length, audit.length, queue.length, delivered.length], [0, 0, 0, 0]);
  user.region = principal.region;
  assert.equal((await post(commit, true)).status, 200);
  assert.deepEqual([stored.length, audit.length, queue.length], [1, 1, 1]);
  assert.deepEqual(queue[0].semantics?.clinical, { ...annotation, roleId: 'clinical.dm' });
  assert.equal((await capture.drainKnowledgeCaptureOutbox()).done, 1);
});

test('HTTP 预览在无变化和 HOLD 行同样校验场景、字段、岗位、行数及插件动作', async t => {
  const { post, input, old, scope, stored, audit, queue } = await previewFixture(t);
  const wrong = { ...old, scope: { ...scope, scenario: 'dvp.revise' } };
  for (const change of [
    { beforeRows: [wrong], afterRows: [wrong] }, { beforeRows: [], afterRows: [wrong] },
    { beforeRows: [wrong], afterRows: [] }, { afterRows: [{ ...old, action: 'DUAL_FLAG' }] },
    { afterRows: [{ ...old, scope: { ...scope, roleId: 'clinical.dm' } }] }, { roleId: 'clinical.dm' },
    { afterRows: [{ ...old, scope: { ...scope, field: 'unknown' } }] }, { beforeRows: [old, old] },
    { beforeRows: [], afterRows: [] }, { afterRows: [old], reasonCode: 'free text' },
    { beforeRows: [{ ...old, rawValue: 'forbidden' }] }, { projectId: 'P1' },
  ]) {
    const reply: Response = await post({ ...input, ...change });
    assert.equal(reply.status, 400, JSON.stringify(change));
  }
  const rows = Array.from({ length: 500 }, (_, index) => ({
    ...old, key: 'key' + index, scope: { ...scope, field: 'F' + index },
  }));
  const valid = await post({ ...input, beforeRows: rows, afterRows: rows });
  assert.equal(valid.status, 200);
  assert.deepEqual(await valid.json(), { readOnly: true, deltas: [] });
  assert.equal((await post({ ...input, beforeRows: [...rows, old] })).status, 413);
  assert.equal((await post({ ...input, afterRows: [...rows, old] })).status, 413);
  assert.deepEqual([stored.length, audit.length, queue.length], [0, 0, 0]);
});

test('HTTP 预览与写入共用工作权限、租户、区域、项目、岗位约束', async t => {
  const { post, input, user, state, stored, audit, queue } = await previewFixture(t);
  user.role = 'ops';
  assert.equal((await post(input)).status, 403);
  delete user.role;
  for (const change of [{ orgId: 'OTHER' }, { region: 'OTHER' }, { projectId: 'P2' }]) {
    state.current = { ...run, knowledge: { ...run.knowledge!, ...change } };
    assert.equal((await post(input)).status, 403);
  }
  state.current = { ...run, clinicalRoleSelection: undefined };
  assert.equal((await post(input)).status, 400);
  state.current = { ...run, knowledge: undefined };
  assert.equal((await post(input)).status, 400);
  state.current = undefined;
  assert.equal((await post(input)).status, 404);
  assert.deepEqual([stored.length, audit.length, queue.length], [0, 0, 0]);
});

test('F07 规则工件与登记版本、岗位和规则位置绑定，附件改名不改变指向，多义、过期、跨运行均失败', async () => {
  const { capture, state, queue, stored, delivered } = fixture();
  const submit = (patch: object = {}) => capture.recordHumanCorrection(run.runId, 'memo', principal, { ...annotation, ...patch });
  const target = { ...state.files[0], runId: run.runId };
  const extra = { ...state.files[0], name: 'README.md', digest: '3'.repeat(64) };
  submit();
  state.files.unshift(extra);
  submit();
  extra.name = 'z_README.md';
  submit();
  const ref = queue[0].semantics!.evidence.artifactRef;
  assert.match(ref!, /^[0-9a-f]{64}$/);
  for (const event of queue) {
    assert.equal(event.artifactDigest, target.digest);
    assert.equal(event.semantics!.evidence.artifactDigest, target.digest);
    assert.equal(event.semantics!.evidence.artifactRef, ref);
    assert.ok(!JSON.stringify(event).includes('rules.xlsx'));
  }
  state.files.push({ ...extra, name: 'review.xlsx' });
  assert.throws(() => submit(), /CORRECTION_ARTIFACT_UNRESOLVED/);
  for (const patch of [{ runId: 'another' }, { createdAt: '2026-12-16' }, { digest: extra.digest }, { name: extra.name }])
    assert.throws(() => submit({ target: { ...target, ...patch } }), /CORRECTION_ARTIFACT_UNRESOLVED/);
  assert.equal(stored.length, 3);
  submit({ target, visit: 'W7' });
  assert.notEqual(queue.at(-1)!.semantics!.evidence.artifactRef, ref);
  assert.equal((await capture.drainKnowledgeCaptureOutbox()).done, 4);
  assert.equal(delivered.length, 4);
  state.files[1].createdAt = '2026-12-18';
  assert.equal((await capture.drainKnowledgeCaptureOutbox()).retried, 4);
  assert.equal(delivered.length, 4);
  state.files = [];
  assert.throws(() => submit(), /CORRECTION_ARTIFACT_UNRESOLVED/);
});

test('F09 历史缺省及合法无场景可处理，损坏的冻结事实在预览、写入、重放时均隔离', async () => {
  const { capture, state, queue, delivered } = fixture();
  const { before, after, reasonCode, ...scope } = annotation;
  const preview = () => capture.previewHumanCorrections(run.runId, principal, {
    beforeRows: [{ key: 'r', scope, action: before }], afterRows: [{ key: 'r', scope, action: after }], reasonCode,
  });
  const submit = () => capture.recordHumanCorrection(run.runId, 'memo', principal, annotation);
  for (const shape of [{}, { scenario: { id: null, match: 'default', formation: 'single-direct' } }]) {
    const record = { ...run, ...shape } as RunRecord & { scenario?: unknown };
    if (!('scenario' in shape)) delete record.scenario;
    state.current = record;
    assert.equal(preview().deltas[0].state, 'REVIEW');
    submit();
  }
  const valid = { id: annotation.scenario, match: 'declared', formation: 'coauthor' };
  for (const scenario of [null, { id: annotation.scenario, match: 'declared' }, { ...valid, id: '' },
      { ...valid, id: 'bad id' }, { ...valid, match: 'bad' }, { ...valid, id: null }, { ...valid, extra: true }]) {
    state.current = { ...run, scenario } as RunRecord;
    assert.throws(preview, /CORRECTION_SCENARIO_INVALID/);
    assert.throws(submit, /CORRECTION_SCENARIO_INVALID/);
    assert.equal((await capture.drainKnowledgeCaptureOutbox()).retried, 2);
  }
  assert.equal(queue.length, 2);
  assert.equal(delivered.length, 0);
});
