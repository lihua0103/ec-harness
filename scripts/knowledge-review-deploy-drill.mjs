// Real-model knowledge-review deploy drill on PG: creates two throwaway PostgreSQL databases
// (control + knowledge authority), registers the dedicated review app, boots the control
// scheduler plus a real DSH worker (real model), and drives one learning case from PENDING to a
// terminal status through the managed review dispatch. Requires a local PostgreSQL (postgres user)
// and ZAI_CODING_CN_API_KEY with the generated worker profile/.runtime/worker-home.
//
// The executor that actually dispatches is the one configureControlService rebuilds from
// config.worker (it replaces any constructor-injected executor), so every harness option the
// default SDK factory needs (patches/provider/model/maxTokens/timeouts) lives in config.worker.
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlatformControlService } from '../packages/platform-control/src/service.ts';
import { DshProfileExecutor } from '../packages/platform-control/src/worker.ts';
import { PgPlatformStore } from '../packages/platform-control/src/pg/pg-platform-store.ts';
import {
  configureControlService,
  startControlRuntime,
  currentKnowledgeReviewJob,
} from '../packages/platform-control/src/bootstrap.ts';
import { KnowledgeService } from '../packages/platform-knowledge/src/service.ts';
import { createKnowledgeAuthorityStore } from '../packages/platform-knowledge/src/authority-store.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workerHome = path.join(root, '.runtime', 'worker-home');
const psql = 'C:/Program Files/PostgreSQL/18/bin/psql.exe';
const pgPassword = process.env.PG_TEST_PASSWORD ?? '123456';
const suffix = `${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const ctlDb = `ecdrill_ctl_${suffix}`;
const knwDb = `ecdrill_knw_${suffix}`;
const ctlUrl = `postgres://postgres:${pgPassword}@localhost:5432/${ctlDb}`;
const knwUrl = `postgres://postgres:${pgPassword}@localhost:5432/${knwDb}`;
// Worker-side ec-platform-knowledge bundle defaults to the PG authority factory and reads this
// variable, so the worker reviews the same authoritative store the control plane reads below.
process.env.KNOWLEDGE_PG_URL = knwUrl;
const psqlArgs = ['-w', '-h', 'localhost', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1'];
const runPsql = (extraArgs, what) => {
  const result = spawnSync(psql, [...psqlArgs, ...extraArgs], { encoding: 'utf8', env: { ...process.env, PGPASSWORD: pgPassword } });
  if (result.status !== 0) throw new Error(`psql ${what} failed: ${result.stderr.slice(0, 800)}`);
};
const dropAndCreate = (db) => {
  // DROP DATABASE cannot run inside a transaction block, so each statement gets its own psql call.
  runPsql(['-c', `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`], `drop ${db}`);
  runPsql(['-c', `CREATE DATABASE ${db}`], `create ${db}`);
};
const applySql = (db, file) => runPsql(['-f', file, '-d', db], `schema ${db}`);
dropAndCreate(ctlDb);
dropAndCreate(knwDb);
applySql(ctlDb, path.join(root, 'packages', 'platform-control', 'pg', 'control-schema.sql'));
// The schema ladder updates store_identity, which identity.sql creates — same order as the PG
// repro test's ladder scenario (identity.sql → schema-ladder.sql).
applySql(knwDb, path.join(root, 'packages', 'platform-knowledge', 'pg', 'identity.sql'));
applySql(knwDb, path.join(root, 'packages', 'platform-knowledge', 'pg', 'schema-ladder.sql'));
const temp = await mkdtemp(path.join(tmpdir(), 'knowledge-review-drill-'));
const workspace = path.join(temp, 'work');
const contextDir = path.join(temp, 'review-context');
const overlay = path.join(temp, 'worker-model.patch.yml');
const scopesOverlay = path.join(temp, 'worker-knowledge-scopes.patch.yml');
await mkdir(workspace, { recursive: true });
await mkdir(contextDir, { recursive: true });
await writeFile(
  overlay,
  [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      zai-coding-cn:',
    '        api: anthropic-messages',
    '        baseURL: https://open.bigmodel.cn/api/anthropic',
    '        apiKeyEnv: ZAI_CODING_CN_API_KEY',
    '        models:',
    '          - id: glm-5.3-flash',
    '            name: GLM-5.3-Flash',
    '            contextWindow: 1000000',
    '            maxTokens: 32768',
    '            input: [text]',
    '- id: agent-default-model',
    '  config:',
    '    provider: zai-coding-cn',
    '    model: glm-5.3-flash',
    '',
  ].join('\n'),
);
// Deployment scope declaration for the worker-side knowledge bundle: without it every scoped
// review tool call fails closed with KNOWLEDGE_SCOPE_UNAVAILABLE (cordis boundaryFor).
await writeFile(
  scopesOverlay,
  [
    '- id: ec-platform-knowledge',
    '  config:',
    '    scopes:',
    '      - pluginId: dm-dvp',
    '        orgId: org-drill',
    '        region: test',
    '        projectIds: [proj-drill]',
    '',
  ].join('\n'),
);
// Review turns are long (probe: 200-260s with tool loops), so the per-run worker timeout and the
// generation budget leave room for a full review instead of a synthetic gateway failure.
const workerConfig = {
  profile: 'worker', dshHome: workerHome, workspace, patches: [overlay, scopesOverlay],
  provider: 'zai-coding-cn', model: 'glm-5.3-flash', maxTokens: 16384,
  timeoutMs: 300000, initializeTimeoutMs: 60000, runtimeBundleDigest: 'b'.repeat(64),
};
const executor = new DshProfileExecutor(workerConfig);
const pgStore = new PgPlatformStore({ connectionString: ctlUrl });
const service = new PlatformControlService(path.join(temp, 'control.sqlite'), executor, undefined, {
  store: pgStore,
  artifactRoot: path.join(temp, 'artifacts'),
});
const knowledge = new KnowledgeService(createKnowledgeAuthorityStore({ connectionString: knwUrl }));
const operator = { actorId: 'session:drill', kind: 'operator' };
// In-process knowledge access seam: the review job pulls/reads cases through this adapter, which
// ignores the control-plane principal and forwards to the authoritative store.
const knowledgeAccess = {
  async learningCaseOpen(_principal, context, input) {
    return knowledge.learningCaseOpen(context, input);
  },
  async learningCases(_principal, context, options) {
    return knowledge.learningCases(context, options);
  },
  async learningCaseDispose(_principal, context, caseId, disposition, reason) {
    return knowledge.learningCaseDispose(context, caseId, disposition, reason);
  },
  // Scheduler tick drains the knowledge validation pump through the access seam; forward to the
  // authoritative store (no validation tasks exist in the drill scope, so this is a no-op pump).
  async drainValidationTasks(_principal, options) {
    return knowledge.drainValidationTasks(options);
  },
};
service.setKnowledgeAccess(knowledgeAccess);
const config = {
  worker: { ...workerConfig, osDomainPolicy: 'development-double' },
  scheduler: { enabled: true, intervalMs: 2000 },
  knowledgeScope: { mode: 'enterprise', orgId: 'org-drill', region: 'test' },
  knowledgeReview: {
    enabled: true,
    scopes: [{ pluginId: 'dm-dvp', orgId: 'org-drill', region: 'test', projectId: 'proj-drill' }],
    runner: {
      appId: 'ec-platform-knowledge-review', appVersion: '1.0.0',
      principal: { actorId: 'service:knowledge-review', kind: 'operator', role: 'pilot' },
    },
    contextDirectory: contextDir,
  },
};
configureControlService(service, config);
if (currentKnowledgeReviewJob(service) === undefined) {
  console.error('review job absent');
  service.close();
  knowledge.close();
  process.exit(1);
}
const supervisor = { actorId: 'service:drill', kind: 'service' };
service.registerApp({
  descriptor: {
    appId: 'ec-platform-knowledge-review', version: '1.0.0',
    displayName: 'Knowledge review drill',
    description: 'Deploy drill only; worker reviews one learning case to a terminal status.',
    resultTypes: ['text', 'file'],
    accountability: {
      businessOwner: 'knowledge.review',
      capabilityLimits: ['部署演练合成应用：只复盘演练个案，不访问真实项目数据'],
      acceptanceSamples: ['scripts/knowledge-review-deploy-drill.mjs'],
    },
  },
  requiredCapabilities: [{ capabilityId: 'ec-platform-knowledge', version: '1.0.0' }],
  providers: [{
    capabilityId: 'ec-platform-knowledge', version: '1.0.0',
    pluginId: 'ec-platform-knowledge', pluginVersion: '1.0.0', artifactDigest: 'a'.repeat(64),
    protocolVersion: '1', inputSchemaVersion: '1', outputSchemaVersion: '1', dependencies: [],
  }],
  runtimeBundleDigest: 'b'.repeat(64),
}, operator);
service.setDefaultRelease('ec-platform-knowledge-review', '1.0.0', { expectedRevision: null }, operator);
const caseContext = { pluginId: 'dm-dvp', projectId: 'proj-drill', orgId: 'org-drill', region: 'test' };
const { case: learningCase } = knowledge.learningCaseOpen(caseContext, {
  sourceEvent: {
    eventId: `ev-drill-${Date.now()}`, contributor: 'drill', projectionVersion: '1',
    kind: 'run.failed', runId: 'run-drill-src',
  },
  hypothesisKey: 'PENDING_ANALYSIS',
});
const caseId = learningCase.caseId;
console.log(`caseId=${caseId} ctlDb=${ctlDb} knwDb=${knwDb} temp=${temp}`);
const runtime = startControlRuntime(service, config);
let caseStatus = 'PENDING';
let run;
for (let attempt = 0; attempt < 300; attempt++) {
  await new Promise((resolve) => setTimeout(resolve, 2000));
  caseStatus = knowledge.learningCases(caseContext, { caseId })[0]?.status ?? 'PENDING';
  run = service.getStorePort().runByIdempotencyKey('ec-platform-knowledge-review', `kreview:${caseId}:1`);
  const runState = run?.snapshot.state;
  if (caseStatus !== 'PENDING' || ['FAILED', 'CANCELLED', 'UNKNOWN'].includes(runState)) break;
}
const reviewStats = currentKnowledgeReviewJob(service)?.stats();
console.log(JSON.stringify({
  caseId,
  caseStatus,
  runId: run?.runId ?? null,
  runState: run?.snapshot.state ?? null,
  runReason: run?.snapshot.reason ?? null,
  reviewStats,
}, null, 2));
runtime.stop();
service.close();
pgStore.close();
knowledge.close();
const confirmed = ['NO_REUSABLE', 'PROPOSED', 'CONFLICT'].includes(caseStatus) && run?.snapshot.state === 'SUCCEEDED';
if (confirmed) {
  await rm(temp, { recursive: true, force: true });
  runPsql(['-c', `DROP DATABASE IF EXISTS ${ctlDb} WITH (FORCE)`], 'drop control database');
  runPsql(['-c', `DROP DATABASE IF EXISTS ${knwDb} WITH (FORCE)`], 'drop knowledge database');
} else {
  console.error(`drill failed; evidence retained: databases ${ctlDb} + ${knwDb}, files at ${temp}`);
  process.exitCode = 1;
}
