/** 训练控制面路由用例：用 node:http 起最小服务，适配层只做「解析方法/路径/query/JSON 体 → 调
 *  handleTrainingRequest → 写状态码与 JSON；错误按 http-error-status 的例外表映射」，覆盖每条路由
 *  （方法、路径参数、query、请求体透传、201、409 TRAINING_REVISION_STALE、404 TRAINING_NOT_FOUND）
 *  与不匹配返回 null。夹具口径同 training-http-service.test.ts：真实台账落 $TEMP 临时目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TrainingLedger } from '../src/training.js';
import type { Principal } from '../src/policy.js';
import { typedErrorCodeStatus } from '../src/http-error-status.js';
import {
  createTrainingService,
  trainingRevisionOf,
  type ArmBinding,
  type TrainingService,
} from '../src/training/training-http-service.js';
import { handleTrainingRequest, matchTrainingRoute } from '../src/training/training-routes.js';

const sha = (c: string) => c.repeat(64);
const principal: Principal = { actorId: 'op-1', kind: 'operator' };
const inputs = () => [{ logicalName: 'protocol', sha256: sha('a'), type: 'protocol.docx' }];
const baseline = () => Object.fromEntries(['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-6', 'C-7', 'C-8', 'C-9'].map((k) => [k, { hash: sha('b'), value: k }]));
const bindingOf = (runId: string): ArmBinding => ({
  runId,
  inputManifestDigest: sha('c'),
  taskBookHash: sha('d'),
  modelSelectionId: 'sel-1',
  modelRuntimeBundleDigest: sha('e'),
  scorerVersion: sha('f'),
});

/** 读请求体：空体给 undefined，非 JSON 由适配层按 REQUEST_JSON_INVALID 拒绝（与本路由无关）。 */
const readJsonBody = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
};

const writeJson = (res: ServerResponse, status: number, body: unknown): void => {
  const text = JSON.stringify(body ?? null);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
};

/** 最小适配层：只做协议转换；路由未命中给 404，错误按例外表映射状态码。 */
const startAdapter = async (service: TrainingService) => {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const segments = url.pathname.split('/').filter(Boolean);
    try {
      const result = await handleTrainingRequest(service, {
        method: req.method ?? 'GET',
        segments,
        query: url.searchParams,
        readJsonBody: () => readJsonBody(req),
        principal,
      });
      if (result === null) {
        writeJson(res, 404, { ok: false, code: 'ROUTE_NOT_MATCHED' });
        return;
      }
      writeJson(res, result.status, result.body);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      const text = typeof code === 'string' ? code : 'PLATFORM_OPERATION_FAILED';
      writeJson(res, typedErrorCodeStatus(text), { ok: false, code: text, detail: (error as Error).message });
    }
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
};

/** 一套真实台账 + 服务 + 适配服务；临时目录用例结束即删。 */
const rig = async (t: import('node:test').TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'ctrl-training-routes-'));
  const ledger = new TrainingLedger(join(dir, 'training-ledger.json'), () => '2026-12-10T00:00:00Z');
  const service = createTrainingService({ ledger, authorize: () => undefined, now: () => '2026-12-10T00:00:00Z' });
  const api = await startAdapter(service);
  t.after(async () => {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { ledger, service, api, dir };
};

const call = async (api: { url: string }, method: string, path: string, body?: unknown) => {
  const response = await fetch(`${api.url}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

/** 登记 + 冻结基线，供轮次用例复用。 */
const frozenProject = async (api: { url: string }) => {
  const project = (await call(api, 'POST', '/api/training/projects', {
    codeName: 'SYNTH-2020', controlledDir: 'D:/synthetic/controlled', inputs: inputs(), masterDigest: sha('9'),
  })).body;
  const frozen = (await call(api, 'POST', `/api/training/projects/${project.projectId}/baseline`, { baseline: baseline() })).body;
  return frozen;
};

test('matchTrainingRoute：方法与路径分段决定 op，非训练路径返回 null', () => {
  assert.deepEqual(matchTrainingRoute('GET', ['api', 'training', 'projects']), { op: 'project.list', params: {} });
  assert.deepEqual(matchTrainingRoute('POST', ['api', 'training', 'projects']), { op: 'project.register', params: {} });
  assert.deepEqual(matchTrainingRoute('GET', ['api', 'training', 'projects', 'tp-1']), { op: 'project.get', params: { projectId: 'tp-1' } });
  assert.deepEqual(
    matchTrainingRoute('POST', ['api', 'training', 'projects', 'tp-1', 'baseline']),
    { op: 'project.baseline.freeze', params: { projectId: 'tp-1' } },
  );
  assert.deepEqual(
    matchTrainingRoute('POST', ['api', 'training', 'projects', 'tp-1', 'baseline', 'recompute']),
    { op: 'project.baseline.recompute', params: { projectId: 'tp-1' } },
  );
  assert.deepEqual(
    matchTrainingRoute('POST', ['api', 'training', 'projects', 'tp-1', 'transition']),
    { op: 'project.transition', params: { projectId: 'tp-1' } },
  );
  assert.deepEqual(matchTrainingRoute('GET', ['api', 'training', 'rounds']), { op: 'round.list', params: {} });
  assert.deepEqual(matchTrainingRoute('POST', ['api', 'training', 'rounds']), { op: 'round.create', params: {} });
  assert.deepEqual(matchTrainingRoute('GET', ['api', 'training', 'rounds', 'tr-1']), { op: 'round.get', params: { roundId: 'tr-1' } });
  assert.deepEqual(
    matchTrainingRoute('POST', ['api', 'training', 'rounds', 'tr-1', 'transition']),
    { op: 'round.transition', params: { roundId: 'tr-1' } },
  );
  assert.deepEqual(matchTrainingRoute('POST', ['api', 'training', 'rounds', 'tr-1', 'stop']), { op: 'round.stop', params: { roundId: 'tr-1' } });
  assert.deepEqual(
    matchTrainingRoute('POST', ['api', 'training', 'rounds', 'tr-1', 'acceptance']),
    { op: 'round.acceptance', params: { roundId: 'tr-1' } },
  );
  assert.deepEqual(
    matchTrainingRoute('POST', ['api', 'training', 'rounds', 'tr-1', 'process-audit']),
    { op: 'round.processAudit', params: { roundId: 'tr-1' } },
  );
  assert.deepEqual(
    matchTrainingRoute('POST', ['api', 'training', 'rounds', 'tr-1', 'classification-coverage']),
    { op: 'round.classificationCoverage', params: { roundId: 'tr-1' } },
  );
  assert.deepEqual(matchTrainingRoute('POST', ['api', 'training', 'rounds', 'tr-1', 'arms']), { op: 'round.armPlan', params: { roundId: 'tr-1' } });
  assert.deepEqual(matchTrainingRoute('GET', ['api', 'training', 'rounds', 'tr-1', 'delta']), { op: 'round.delta', params: { roundId: 'tr-1' } });
  assert.deepEqual(matchTrainingRoute('POST', ['api', 'training', 'arms', 'ta-1', 'bind']), { op: 'arm.bind', params: { armId: 'ta-1' } });
  assert.deepEqual(matchTrainingRoute('POST', ['api', 'training', 'arms', 'ta-1', 'transition']), { op: 'arm.transition', params: { armId: 'ta-1' } });
  assert.deepEqual(matchTrainingRoute('POST', ['api', 'training', 'arms', 'ta-1', 'score']), { op: 'arm.score', params: { armId: 'ta-1' } });
  // 带不带 api 前缀都认；方法不符、路径形状不符一律不匹配。
  assert.deepEqual(matchTrainingRoute('GET', ['training', 'projects']), { op: 'project.list', params: {} });
  assert.equal(matchTrainingRoute('PUT', ['api', 'training', 'projects']), null);
  assert.equal(matchTrainingRoute('GET', ['api', 'training', 'projects', 'tp-1', 'transition']), null);
  assert.equal(matchTrainingRoute('GET', ['api', 'training', 'rounds', 'tr-1', 'arms']), null);
  assert.equal(matchTrainingRoute('GET', ['api', 'training', 'arms', 'ta-1', 'bind']), null);
  assert.equal(matchTrainingRoute('GET', ['api', 'training', 'unknown']), null);
  assert.equal(matchTrainingRoute('GET', ['api', 'works']), null);
});

test('handleTrainingRequest：非训练路径返回 null，不调服务', async (t) => {
  const { service } = await rig(t);
  const result = await handleTrainingRequest(service, {
    method: 'GET',
    segments: ['api', 'works'],
    query: new URLSearchParams(),
    readJsonBody: async () => undefined,
    principal,
  });
  assert.equal(result, null);
});

test('项目路由：登记 201、清单 items、详情、基线冻结与重算、状态推进与 409', async (t) => {
  const { api } = await rig(t);
  const registered = await call(api, 'POST', '/api/training/projects', {
    codeName: 'SYNTH-2020', controlledDir: 'D:/synthetic/controlled', inputs: inputs(), masterDigest: sha('9'),
  });
  assert.equal(registered.status, 201);
  assert.equal(registered.body.state, 'REGISTERED');
  assert.equal(registered.body.masterDigestPresent, true, '请求体里的母本摘要只外发存在性');
  assert.equal('masterDigest' in registered.body, false);
  assert.equal(registered.body.controlledDir, 'D:/synthetic/controlled', '请求体字段透传到服务');
  const projectId = registered.body.projectId as string;

  const listed = await call(api, 'GET', '/api/training/projects');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.items.map((p: { projectId: string }) => p.projectId), [projectId]);
  const got = await call(api, 'GET', `/api/training/projects/${projectId}`);
  assert.equal(got.status, 200);
  assert.equal(got.body.revision, registered.body.revision);

  const frozen = await call(api, 'POST', `/api/training/projects/${projectId}/baseline`, { baseline: baseline() });
  assert.equal(frozen.status, 200);
  assert.equal(frozen.body.state, 'BASELINE_FROZEN');
  assert.equal(frozen.body.baselineVersion, 1);
  const recomputed = await call(api, 'POST', `/api/training/projects/${projectId}/baseline/recompute`, { baseline: baseline() });
  assert.equal(recomputed.status, 200);
  assert.equal(recomputed.body.baselineVersion, 2);

  const stale = await call(api, 'POST', `/api/training/projects/${projectId}/transition`, { to: 'ACTIVE', expectedRevision: 'deadbeefdeadbeef' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'TRAINING_REVISION_STALE');
  const moved = await call(api, 'POST', `/api/training/projects/${projectId}/transition`, { to: 'ACTIVE', expectedRevision: recomputed.body.revision });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.state, 'ACTIVE');

  const missing = await call(api, 'GET', '/api/training/projects/tp-missing');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'TRAINING_NOT_FOUND');
});

test('轮次路由：建轮 201、清单带 projectId 过滤、详情带 missingGates、四个写动作', async (t) => {
  const { api } = await rig(t);
  const project = await frozenProject(api);
  const created = await call(api, 'POST', '/api/training/rounds', { projectId: project.projectId, kind: 'R0' });
  assert.equal(created.status, 201);
  assert.equal(created.body.kind, 'R0');
  assert.deepEqual(created.body.missingGates, ['PRE_R0_ENV']);
  const roundId = created.body.roundId as string;

  const all = await call(api, 'GET', '/api/training/rounds');
  assert.equal(all.status, 200);
  assert.equal(all.body.items.length, 1);
  const filtered = await call(api, 'GET', `/api/training/rounds?projectId=${project.projectId}`);
  assert.equal(filtered.body.items.length, 1);
  const otherProject = await call(api, 'GET', '/api/training/rounds?projectId=tp-other');
  assert.deepEqual(otherProject.body.items, [], 'query 里的 projectId 透传到服务');

  const got = await call(api, 'GET', `/api/training/rounds/${roundId}`);
  assert.equal(got.status, 200);
  assert.equal(got.body.revision, created.body.revision);
  assert.deepEqual(got.body.missingGates, ['PRE_R0_ENV']);

  const stale = await call(api, 'POST', `/api/training/rounds/${roundId}/transition`, { to: 'READY', expectedRevision: 'ffffffffffffffff' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'TRAINING_REVISION_STALE');
  // C-40：前置闸未过时 READY 被显式拒绝（409 TRAINING_GATE_UNMET），不再绕闸推进。
  const gated = await call(api, 'POST', `/api/training/rounds/${roundId}/transition`, { to: 'READY', expectedRevision: created.body.revision });
  assert.equal(gated.status, 409);
  assert.equal(gated.body.code, 'TRAINING_GATE_UNMET');

  const accepted = await call(api, 'POST', `/api/training/rounds/${roundId}/acceptance`, {
    key: 'PRE_R0_ENV', verdict: 'PASS', expectedRevision: created.body.revision,
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.acceptance.PRE_R0_ENV, 'PASS', '请求体的 key/verdict 透传到台账');
  assert.deepEqual(accepted.body.missingGates, []);

  // 闸全过后 READY 放行（C-40 的正向路径）。
  const ready = await call(api, 'POST', `/api/training/rounds/${roundId}/transition`, { to: 'READY', expectedRevision: accepted.body.revision });
  assert.equal(ready.status, 200);
  assert.equal(ready.body.state, 'READY');

  const audited = await call(api, 'POST', `/api/training/rounds/${roundId}/process-audit`, { done: true, expectedRevision: ready.body.revision });
  assert.equal(audited.body.processAuditDone, true);
  const covered = await call(api, 'POST', `/api/training/rounds/${roundId}/classification-coverage`, { coverage: 1, expectedRevision: audited.body.revision });
  assert.equal(covered.body.classificationCoverage, 1);
  const stopped = await call(api, 'POST', `/api/training/rounds/${roundId}/stop`, { event: 'operator-stop', expectedRevision: covered.body.revision });
  assert.deepEqual(stopped.body.stopEvents, ['operator-stop']);

  const emptyEvent = await call(api, 'POST', `/api/training/rounds/${roundId}/stop`, { event: '', expectedRevision: stopped.body.revision });
  assert.equal(emptyEvent.status, 400);
  assert.equal(emptyEvent.body.code, 'TRAINING_INPUT_INVALID');
  const missingRound = await call(api, 'GET', '/api/training/rounds/tr-missing');
  assert.equal(missingRound.status, 404);
  assert.equal(missingRound.body.code, 'TRAINING_NOT_FOUND');
});

test('轮次视图的每个臂带 revision；臂写路由按该 revision 比对', async (t) => {
  const { api } = await rig(t);
  const project = await frozenProject(api);
  const round = (await call(api, 'POST', '/api/training/rounds', { projectId: project.projectId, kind: 'R5' })).body;
  const off = await call(api, 'POST', `/api/training/rounds/${round.roundId}/arms`, { knowledgeMode: 'OFF', spec: { budget: '1x' } });
  assert.equal(off.status, 201);
  assert.equal(off.body.knowledgeAnnotation, 'disabled-by-arm');
  assert.equal(off.body.revision.length, 16);
  assert.equal(off.body.revision, trainingRevisionOf({ ...off.body, revision: undefined }), '臂修订号口径与 trainingRevisionOf 一致');
  const on = await call(api, 'POST', `/api/training/rounds/${round.roundId}/arms`, { knowledgeMode: 'ON', spec: { budget: '1x' } });
  assert.equal(on.status, 201);

  const read = await call(api, 'GET', `/api/training/rounds/${round.roundId}`);
  assert.equal(read.body.arms.length, 2);
  for (const arm of read.body.arms) assert.equal(typeof arm.revision, 'string', '轮次视图的臂都带 revision');
  const offInRound = read.body.arms.find((a: { knowledgeMode: string }) => a.knowledgeMode === 'OFF');
  assert.equal(offInRound.revision, trainingRevisionOf({ ...offInRound, revision: undefined }));

  const boundOff = await call(api, 'POST', `/api/training/arms/${off.body.armId}/bind`, bindingOf('run-off'));
  assert.equal(boundOff.status, 200);
  assert.equal(boundOff.body.state, 'BOUND');
  const boundOn = await call(api, 'POST', `/api/training/arms/${on.body.armId}/bind`, {
    ...bindingOf('run-on'), snapshotDigest: sha('1'),
  });
  assert.equal(boundOn.body.state, 'BOUND');

  const stale = await call(api, 'POST', `/api/training/arms/${boundOff.body.armId}/transition`, { to: 'DISPATCHED', expectedRevision: '0000000000000000' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'TRAINING_REVISION_STALE');
  const offDispatched = await call(api, 'POST', `/api/training/arms/${boundOff.body.armId}/transition`, { to: 'DISPATCHED', expectedRevision: boundOff.body.revision });
  assert.equal(offDispatched.status, 200);
  assert.equal(offDispatched.body.state, 'DISPATCHED');
  const offTerminated = await call(api, 'POST', `/api/training/arms/${off.body.armId}/transition`, { to: 'TERMINATED', expectedRevision: offDispatched.body.revision });
  const onDispatched = await call(api, 'POST', `/api/training/arms/${on.body.armId}/transition`, { to: 'DISPATCHED', expectedRevision: boundOn.body.revision });
  const onTerminated = await call(api, 'POST', `/api/training/arms/${on.body.armId}/transition`, { to: 'TERMINATED', expectedRevision: onDispatched.body.revision });
  assert.equal(offTerminated.body.state, 'TERMINATED');
  assert.equal(onTerminated.body.state, 'TERMINATED');

  const scoredOff = await call(api, 'POST', `/api/training/arms/${off.body.armId}/score`, { score: { hit: 0.4 } });
  assert.equal(scoredOff.status, 200);
  assert.equal(scoredOff.body.state, 'SCORED');
  const scoredOn = await call(api, 'POST', `/api/training/arms/${on.body.armId}/score`, { score: { hit: 0.7, recall: null } });
  assert.equal(scoredOn.body.score.hit, 0.7, '请求体的 score 透传到台账');

  const delta = await call(api, 'GET', `/api/training/rounds/${round.roundId}/delta?metric=hit`);
  assert.equal(delta.status, 200);
  assert.equal(delta.body.off, 0.4);
  assert.equal(delta.body.on, 0.7);
  assert.ok(Math.abs(delta.body.delta - 0.3) < 1e-9);
  const unscored = await call(api, 'GET', `/api/training/rounds/${round.roundId}/delta?metric=recall`);
  assert.deepEqual(unscored.body, { off: null, on: null, delta: null }, '未出分时三项皆 null，不伪装 0');

  const missingArm = await call(api, 'POST', '/api/training/arms/ta-missing/transition', { to: 'BOUND', expectedRevision: '0000000000000000' });
  assert.equal(missingArm.status, 404);
  assert.equal(missingArm.body.code, 'TRAINING_NOT_FOUND');
  const missingRound = await call(api, 'GET', '/api/training/rounds/tr-missing/delta?metric=hit');
  assert.equal(missingRound.status, 404);
});

test('不匹配的训练路径走适配层 404，请求体非对象按入参非法 400', async (t) => {
  const { api } = await rig(t);
  const unknown = await call(api, 'GET', '/api/training/arms/ta-1');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, 'ROUTE_NOT_MATCHED');
  const badBody = await call(api, 'POST', '/api/training/projects', [1, 2]);
  assert.equal(badBody.status, 400);
  assert.equal(badBody.body.code, 'TRAINING_INPUT_INVALID');
});
