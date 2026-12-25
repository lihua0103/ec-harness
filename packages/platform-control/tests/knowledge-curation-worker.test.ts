/** knowledge.curate 执行端回归：运行标记、per-run reviewTools patch 随单投递（进程内与子进程）、
 *  workerPrompt 的 curation 角色指引（已发布快照与 fallback）与【已激活临床经验】段。合成夹具。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClinicalRoleSnapshot } from '@ec-clinical/platform-knowledge';
import { PlatformControlService, type RunOutcome } from '../src/service.js';
import { DshProfileExecutor, workerPrompt, type WorkerHarnessFactory } from '../src/worker.js';
import { ChildProcessWorkerExecutor, type ChildWorkerConfig } from '../src/child-worker.js';
import {
  isKnowledgeCurationRun,
  KNOWLEDGE_CURATION_PATCH_FILE,
  KNOWLEDGE_CURATION_PATCH_YAML,
  KNOWLEDGE_CURATION_ROLE_SELECTION,
  KNOWLEDGE_CURATION_SCENARIO,
  KNOWLEDGE_ENGINEER_FALLBACK_GUIDANCE,
  KNOWLEDGE_ENGINEER_ROLE_ID,
  KNOWLEDGE_ENGINEER_ROLE_VERSION,
} from '../src/scenarios/knowledge-curation.js';
import { KNOWLEDGE_EXCERPT_PROMPT_HEADER } from '../src/knowledge-binding.js';
import type { Principal } from '../src/policy.js';
import type { RunRecord } from '../src/store.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:kn-curation-worker', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:kn-curation-worker', kind: 'service' };

const curationInput = (caseId = 'case-1', launchId = `kcurate:${caseId}:1`) => ({
  kind: 'knowledge-curation',
  schemaVersion: 1,
  launchId,
  case: { schemaVersion: 1, caseId, pluginId: 'dm-dvp', orgId: 'org-a', generatedAt: '2026-12-21T00:00:00.000Z' },
  clinicalRoleSelection: KNOWLEDGE_CURATION_ROLE_SELECTION,
});

test('运行标记：kind=knowledge-curation 且 launchId 呈 kcurate: 前缀才识别，其余一律 false', () => {
  assert.equal(isKnowledgeCurationRun({ input: curationInput() }), true);
  assert.equal(isKnowledgeCurationRun({ input: { kind: 'knowledge-curation', case: {} } }), false);
  assert.equal(isKnowledgeCurationRun({ input: { kind: 'knowledge-curation', launchId: 'worker-run-1' } }), false);
  assert.equal(isKnowledgeCurationRun({ input: { kind: 'knowledge-review', launchId: 'kcurate:c:1' } }), false);
  assert.equal(isKnowledgeCurationRun({ input: { kind: 'knowledge-review', launchId: 'kreview:c:1' } }), false);
  assert.equal(isKnowledgeCurationRun({ input: 'knowledge-curation' }), false);
  assert.equal(isKnowledgeCurationRun({}), false);
  assert.equal(isKnowledgeCurationRun(null), false);
});

test('进程内执行器：curation Run 随单投递 knowledge-curation patch（reviewTools=true，与常量逐字一致）', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kn-curation-leg-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  t.after(async () => { service.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const app = service.registerApp(draft(), operator);
  const base = service.createRun('listing', '1.0.0', {}, operator);
  const dshHome = join(root, 'home');
  await mkdir(dshHome, { recursive: true });
  await mkdir(join(root, 'work'));
  const config = {
    profile: 'synthetic', dshHome, workspace: join(root, 'work'),
    runtimeBundleDigest: app.plan.runtimeBundleDigest, timeoutMs: 5000, killTimeoutMs: 2000, shutdownTimeoutMs: 25,
  };
  const captured: { patches?: string[] } = {};
  const factory: WorkerHarnessFactory = {
    async create(_config, _runId, _model, hooks) {
      captured.patches = hooks?.patches === undefined ? undefined : [...hooks.patches];
      return {
        async run() { return { sessionId: 's', finalResponse: 'ok', finishReason: 'completed', events: [], notifications: [] }; },
        async close() {},
      };
    },
  };
  const executor = new DshProfileExecutor(config, factory);
  const curationRun = { ...base, input: curationInput() } as unknown as RunRecord;
  const launch = await executor.dispatch({ run: curationRun, plan: app.plan, launchId: 'kcurate-launch', fencingToken: 1 });
  const outcome = await launch.outcome as RunOutcome;
  assert.equal(outcome.exitProven, true);
  const patches = captured.patches ?? [];
  assert.equal(patches.length, 1, '无绑定知识时只投 curation patch');
  assert.ok(patches[0].endsWith(KNOWLEDGE_CURATION_PATCH_FILE), `patch 文件名按约定：${patches[0]}`);
  const patchText = await readFile(patches[0], 'utf8');
  assert.equal(patchText, KNOWLEDGE_CURATION_PATCH_YAML, '契约串逐字一致');
  assert.ok(patchText.includes('reviewTools: true'), 'patch 带 reviewTools=true');

  // curation Run + 知识绑定：同 bundle id 合并单文件同投，绑定与 reviewTools 同时保留。
  const boundRun = {
    ...base,
    input: curationInput('case-2'),
    knowledge: {
      snapshotDigest: 'c'.repeat(64), total: 1, pluginId: 'dm-dvp', projectId: 'proj-1',
      boundAt: '2026-12-21T00:00:00.000Z',
      records: [{ knowledgeId: 'k.one', revision: 1, contentDigest: 'a'.repeat(64) }],
    },
  } as unknown as RunRecord;
  const boundLaunch = await executor.dispatch({ run: boundRun, plan: app.plan, launchId: 'kcurate-launch-2', fencingToken: 1 });
  await boundLaunch.outcome as RunOutcome;
  const boundPatches = captured.patches ?? [];
  assert.equal(boundPatches.length, 1, '同 id 的绑定与 curation patch 合成单文件同投');
  const boundPatchText = await readFile(boundPatches[0], 'utf8');
  assert.ok(boundPatchText.includes('runBindingFile'), '知识绑定文件路径随单投递');
  assert.ok(boundPatchText.includes('reviewTools: true'), 'curation 工具开关随单投递');

  // 非 curation Run：不投 patch（含 kind=knowledge-review 与缺 kcurate 前缀的手工输入）。
  const plainLaunch = await executor.dispatch({ run: base, plan: app.plan, launchId: 'plain-launch', fencingToken: 1 });
  await plainLaunch.outcome as RunOutcome;
  assert.equal((captured.patches ?? []).length, 0, '普通 Run 不投任何 per-run patch');
});

test('子进程执行器：curation Run 的 job.json harness.patches 含 knowledge-curation patch 文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kn-curation-child-'));
  const workspace = join(root, 'work');
  const dshHome = join(root, 'worker-home');
  await mkdir(workspace, { recursive: true });
  await mkdir(dshHome, { recursive: true });
  const runnerPath = join(root, 'runner.mjs');
  await writeFile(runnerPath, `import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const job = JSON.parse(await readFile(process.argv[2], 'utf8'));
const patchContents = [];
for (const patchPath of job.harness?.patches ?? []) {
  try { patchContents.push({ path: patchPath, content: await readFile(patchPath, 'utf8') }); }
  catch (error) { patchContents.push({ path: patchPath, error: String(error) }); }
}
await writeFile(join(job.workspace, 'job-copy.json'), JSON.stringify({ ...job, patchContents }));
await writeFile(join(job.workspace, 'platform-result.json'), JSON.stringify({ status: 'succeeded', summary: 'ok', artifacts: [] }));
process.stdout.write(JSON.stringify({ type: 'result', result: { sessionId: 's1', finalResponse: 'ok', finishReason: 'completed', events: [
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ id: 'i1', content: [{ type: 'text', text: job.prompt }] }] } },
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
] } }) + '\\n');
process.exit(0);
`);
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: false });
  const syntheticProof: NonNullable<ChildWorkerConfig['verifyTreeStopped']> = async ({ launchId }) => ({ launchId, stopped: true });
  try {
    service.setExecutor(new ChildProcessWorkerExecutor({
      profile: 'worker', dshHome, workspace, runtimeBundleDigest: 'b'.repeat(64),
      runnerPath, developmentDouble: true, timeoutMs: 20_000, killTimeoutMs: 3000,
      verifyTreeStopped: syntheticProof,
    }, {
      record: (launchId, proven) => service.recordExitEvidence(launchId, proven),
      read: (launchId) => service.readExitEvidence(launchId),
    }));
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', curationInput('case-child'), operator);
    await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    let state = service.getRun(run.runId, operator).snapshot.state;
    for (let attempt = 0; attempt < 400 && !['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      state = service.getRun(run.runId, operator).snapshot.state;
    }
    assert.equal(state, 'SUCCEEDED', service.getRun(run.runId, operator).snapshot.reason ?? '');
    const job = JSON.parse(await readFile(join(workspace, run.runId, 'job-copy.json'), 'utf8')) as {
      harness?: { patches?: string[] };
      patchContents?: Array<{ path: string; content?: string; error?: string }>;
    };
    const patches = job.harness?.patches ?? [];
    assert.equal(patches.length, 1, '子进程 curation Run 随单投递一个 patch');
    assert.ok(patches[0].endsWith(KNOWLEDGE_CURATION_PATCH_FILE), `job.harness.patches：${patches.join(',')}`);
    assert.equal(job.patchContents?.[0]?.error, undefined, 'patch 文件在子进程运行时可读');
    assert.equal(job.patchContents?.[0]?.content, KNOWLEDGE_CURATION_PATCH_YAML, '子进程 patch 内容逐字一致');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

const roleSnapshot = (guidance = '已发布角色指引-XYZ') => createClinicalRoleSnapshot([{
  pluginVersion: '2.0.0',
  manifest: {
    pluginId: 'ec-platform-knowledge',
    agent: { version: '1.0.0' },
    clinicalRoles: [{
      id: KNOWLEDGE_ENGINEER_ROLE_ID,
      version: KNOWLEDGE_ENGINEER_ROLE_VERSION,
      topics: ['experience-curation'],
      capabilities: ['platform.knowledge-engineering'],
      priority: 100,
      guidance,
    }],
  } as never,
}]);

const planWithRoles = (clinicalRoles: unknown) => ({
  planDigest: 'plan-test',
  capabilities: [{
    capabilityId: 'ec-platform-knowledge',
    version: '1.0.0',
    pluginId: 'ec-platform-knowledge',
    pluginVersion: '2.0.0',
    artifactDigest: 'a'.repeat(64),
    protocolVersion: '1',
    inputSchemaVersion: '1',
    outputSchemaVersion: '1',
    dependencies: [],
  }],
  ...(clinicalRoles !== undefined ? { clinicalRoles } : {}),
}) as never;

test('workerPrompt：curation Run 输出 platform.knowledge-engineer 角色指引（已发布快照优先；缺失走 fallback）', () => {
  const run = {
    appId: 'ec.platform.knowledge-curation', appVersion: '1.0.0', runId: 'r-cur', input: curationInput(),
  } as unknown as RunRecord;
  const published = workerPrompt(run, planWithRoles(roleSnapshot()), '/ws');
  assert.match(published, /【已发布的临床角色指引】/);
  assert.match(published, /角色 id=platform\.knowledge-engineer version=2\.0\.0/);
  assert.match(published, /已发布角色指引-XYZ/);
  assert.doesNotMatch(published, /provider=fallback/);
  assert.doesNotMatch(published, /clinical-role-judgment\/1/, 'curation Run 不附加结构化输出契约（结论只列个案与候选标识）');
  assert.doesNotMatch(published, /【临床角色结构化输出契约/);

  const fallback = workerPrompt(run, planWithRoles(undefined), '/ws');
  assert.match(fallback, /【已发布的临床角色指引】/);
  assert.match(fallback, /角色 id=platform\.knowledge-engineer version=2\.0\.0 \(provider=fallback\)/);
  assert.ok(fallback.includes(KNOWLEDGE_ENGINEER_FALLBACK_GUIDANCE), '缺失角色快照时输出最小内置角色指引');
  assert.match(fallback, /只提交候选/);
  assert.match(fallback, /不得声称或伪造 ACTIVE/);
  assert.doesNotMatch(fallback, /clinical-role-judgment\/1/, 'fallback 分支同样不附加结构化输出契约');

  // 非 curation Run（输入非 knowledge-curation 标记）仍保留 clinical-role-judgment/1 输出契约。
  const clinicalRun = {
    ...run,
    input: { goal: 'g', clinicalRoleSelection: KNOWLEDGE_CURATION_ROLE_SELECTION },
  } as unknown as RunRecord;
  const clinical = workerPrompt(clinicalRun, planWithRoles(roleSnapshot()), '/ws');
  assert.match(clinical, /角色 id=platform\.knowledge-engineer version=2\.0\.0/);
  assert.match(clinical, /clinical-role-judgment\/1/, '非 curation 临床 Run 沿用既有结构化输出契约');
  assert.match(clinical, /每角色 claims 最多 64 条/);

  // 角色快照在但版本不符：同样回落 fallback（不猜角色）。
  const mismatch = createClinicalRoleSnapshot([{
    pluginVersion: '1.0.0',
    manifest: {
      pluginId: 'ec-platform-knowledge',
      agent: { version: '1.0.0' },
      clinicalRoles: [{
        id: KNOWLEDGE_ENGINEER_ROLE_ID, version: '1.0.0', topics: [], capabilities: [], priority: 1, guidance: '旧版指引',
      }],
    } as never,
  }]);
  const mismatched = workerPrompt(run, planWithRoles(mismatch), '/ws');
  assert.match(mismatched, /provider=fallback/);
  assert.doesNotMatch(mismatched, /旧版指引/);

  // 非 curation Run 不触发 fallback。
  const plainRun = { ...run, input: { goal: 'g' } } as unknown as RunRecord;
  const plain = workerPrompt(plainRun, planWithRoles(undefined), '/ws');
  assert.doesNotMatch(plain, /provider=fallback/);
  assert.doesNotMatch(plain, new RegExp(KNOWLEDGE_ENGINEER_FALLBACK_GUIDANCE.slice(0, 20)));
  assert.ok(KNOWLEDGE_CURATION_SCENARIO.notes?.includes('知识库'));
});

test('workerPrompt：【已激活临床经验】段渲染适用信息与使用提示；无摘要/OFF 臂不输出', () => {
  const base = {
    appId: 'ec.dvp', appVersion: '1.0.0', runId: 'r-ex',
    input: { goal: '生成 DVP' },
  } as unknown as RunRecord;
  const plain = workerPrompt(base, planWithRoles(undefined), '/ws');
  assert.equal(plain.includes(KNOWLEDGE_EXCERPT_PROMPT_HEADER), false, '无 excerpts 时不输出摘要段');

  const excerpts = [
    {
      knowledgeId: 'dvp.field.required', revision: 3, title: '访视检查栏位必填判定',
      edc: ['rave'], scenarios: ['dvp.produce'], topics: ['dvp'], preconditions: ['方案基线 V2 起'],
      notApplicable: ['非本访视表单'], problemSignal: '可选/必填跨版本变化', cause: '方案修订',
      method: '先核对访视与方案版本，再比较字段必填属性', claims: ['W6 LAB RESULT 为 REQUIRED'],
      edcFamily: 'rave', phase: 'III', studyType: 'interventional',
    },
    {
      knowledgeId: 'edc.build.display', revision: 1, title: '其他 EDC 的显示条件经验',
      edc: ['medidata'], scenarios: ['edc.build'], phase: 'II',
    },
  ] as never;
  const withExcerpts = { ...base, knowledge: { declaration: 'consumes', records: [], excerpts } } as unknown as RunRecord;
  const prompt = workerPrompt(withExcerpts, planWithRoles(undefined), '/ws');
  assert.ok(prompt.includes('【已激活临床经验（系统自动绑定）】'), '含摘要段标题');
  assert.ok(prompt.includes('dvp.field.required@r3'));
  assert.ok(prompt.includes('适用 EDC: rave'));
  assert.ok(prompt.includes('适用场景: dvp.produce'));
  assert.ok(prompt.includes('适用前提: 方案基线 V2 起'));
  assert.ok(prompt.includes('不适用/限制: 非本访视表单'));
  assert.ok(prompt.includes('可验证声明: W6 LAB RESULT 为 REQUIRED'));
  assert.ok(prompt.includes('edcFamily=rave'), '泛化 EDC 族可见');
  assert.ok(prompt.includes('phase=III'), '分期可见');
  assert.ok(prompt.includes('studyType=interventional'), '研究类型可见');
  assert.ok(prompt.includes('edc.build.display@r1'), '其他 EDC/场景的适用经验仍保留在摘要中');
  assert.ok(prompt.includes('适用 EDC: medidata'));
  assert.ok(prompt.includes('phase=II'));
  assert.ok(prompt.includes('请先核对每条经验的适用条件'), '提示先核对适用条件');
  assert.ok(prompt.includes('platform_knowledge_search_run'));
  assert.ok(prompt.includes('platform_knowledge_cite'));

  const offRun = {
    ...base,
    knowledge: { declaration: 'declared-none', records: [], excerpts },
  } as unknown as RunRecord;
  const offPrompt = workerPrompt(offRun, planWithRoles(undefined), '/ws');
  assert.equal(offPrompt.includes(KNOWLEDGE_EXCERPT_PROMPT_HEADER), false, 'OFF 臂不注入临床经验摘要');
  assert.match(offPrompt, /本次运行为知识 OFF 臂/);
});
