// 硬化收口（C1/C2/C3 + B2 推送）：工作区 ACL 守卫、出网白名单、短时凭据租约、
// 终态运行把“run→知识版本+结局”聚合并推给知识服务。全部合成数据/临时目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { validateConfig } from '../src/config.js';
import { configureControlService } from '../src/bootstrap.js';
import {
  assertEgressAllowlist,
  declaredEgressHosts,
  staticEnvCredentialSource,
  workspaceWritableByControlIdentity,
} from '../src/child-worker.js';
import { draft } from './helpers.js';
import type { PlatformStore } from '../src/store.js';
import type { RunRepository } from '../src/runs.js';
import type { KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import type { SafeSeed } from '@ec-clinical/platform-knowledge/safety';
import { ChildProcessWorkerExecutor } from '../src/child-worker.js';

const validatorPrincipal = { actorId: 'exec:control-suite', kind: 'validator' as const };
const safeSeed = (id: string): SafeSeed => ({
  knowledgeId: id,
  topics: ['row-logic'],
  cardMeta: null,
  abstraction: {
    applicability: ['Hardening synthetic fixture'],
    method: 'Mark each synthetic duplicate member by an explicit key without filtering other rows.',
    validationStrategy: 'narrow claim',
    limitations: ['Synthetic only; no project or clinical claim.'],
    syntheticCases: [{ input: 'A,A,B', expected: 'true,true,false' }],
    version: '1.0.0',
  },
});
const exitEvidence = (service: PlatformControlService) => ({
  record: (launchId: string, proven: boolean) => service.recordExitEvidence(launchId, proven),
  read: (launchId: string) => service.readExitEvidence(launchId),
});
import { createApprovedAbstractionChecker } from '@ec-clinical/platform-knowledge/safety';
import { readSnapshot } from '@ec-clinical/platform-knowledge/snapshot-readonly';

const probe = (s: PlatformControlService) => s as unknown as { store: PlatformStore; runs: RunRepository };
const operator = { actorId: 'session:hardening', kind: 'operator' as const };
const supervisor = { actorId: 'service:hardening', kind: 'service' as const };
import { PlatformError } from '../src/registry.js';
const invalid = (error: unknown) => error instanceof PlatformError && error.code === 'PLATFORM_CONFIG_INVALID';

async function windowsCommand(file: string, args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    child.stdout?.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    child.once('error', rejectPromise);
    child.once('close', (code) => resolvePromise({ code: code ?? -1, stdout: Buffer.concat(chunks).toString('latin1') }));
  });
}

async function denyCurrentUserWrite(directory: string): Promise<() => void> {
  const { spawnSync } = await import('node:child_process');
  const systemRoot = process.env.SystemRoot ?? 'C:/Windows';
  const identity = spawnSync(join(systemRoot, 'System32', 'whoami.exe'), ['/user'], { encoding: 'latin1' });
  const sid = identity.stdout.match(/S-1-\d+(?:-\d+)+/)?.[0];
  if (identity.status !== 0 || !sid) throw new Error('ACL_IDENTITY_UNAVAILABLE');
  const denied = spawnSync(join(systemRoot, 'System32', 'icacls.exe'), [directory, '/deny', `*${sid}:(W)`], { encoding: 'latin1' });
  if (denied.status !== 0) throw new Error('ACL_DENY_UNAVAILABLE');
  return () => {
    spawnSync(join(systemRoot, 'System32', 'icacls.exe'), [directory, '/remove:d', `*${sid}`], { encoding: 'latin1' });
  };
}

test('C1/C2/C3 配置面：合法形状收下，非法形状拒绝', () => {
  const base = () => ({
    profile: 'synthetic', dshHome: tmpdir(), workspace: tmpdir(), runtimeBundleDigest: 'b'.repeat(64),
    osDomainPolicy: 'development-double' as const,
  });
  const guarded = validateConfig({ worker: { ...base(), workspaceAclGuard: true, egressAllowlist: ['api.example:443'] } }).worker!;
  assert.equal(guarded.workspaceAclGuard, true);
  assert.deepEqual(guarded.egressAllowlist, ['api.example:443']);
  const leased = validateConfig({ worker: { ...base(), credentialLease: { envVar: 'ZAI_CODING_CN_API_KEY', ttlMs: 60_000 } } }).worker!;
  assert.equal(leased.credentialLease?.envVar, 'ZAI_CODING_CN_API_KEY');
  for (const patch of [
    { workspaceAclGuard: 'yes' },
    { egressAllowlist: [] },
    { egressAllowlist: ['bad host'] },
    { credentialLease: { envVar: 'DSH_HOME', ttlMs: 60_000 } },
    { credentialLease: { envVar: 'OK_NAME', ttlMs: 10 } },
  ]) {
    assert.throws(() => validateConfig({ worker: { ...base(), ...patch } }), invalid, JSON.stringify(patch));
  }
});

test('C1：控制身份可写的目录被守卫识别；ACL 拒写后通过', async (t) => {
  const writable = mkdtempSync(join(tmpdir(), 'acl-open-'));
  t.after(() => rmSync(writable, { recursive: true, force: true }));
  assert.equal(await workspaceWritableByControlIdentity(writable), true);

  const denied = mkdtempSync(join(tmpdir(), 'acl-denied-'));
  let restore: () => void;
  try {
    restore = await denyCurrentUserWrite(denied);
  } catch (error) {
    // 环境无法建立 ACL 拒写（无管理员权限 / 沙箱不允许 icacls /deny）时跳过该场景，
    // 而非硬失败——C1 的可写识别仍由上半段断言覆盖。
    rmSync(denied, { recursive: true, force: true });
    t.skip(`ACL 拒写前置条件不可用，跳过拒写识别断言：${(error as Error).message}`);
    return;
  }
  t.after(() => { restore(); rmSync(denied, { recursive: true, force: true }); });
  assert.equal(await workspaceWritableByControlIdentity(denied), false, '拒写目录被识别为不可写');
});

test('C2：出网白名单按补丁声明主机校验，未列出即拒绝', () => {
  const patchText = [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      zai-coding-cn:',
    '        api: anthropic-messages',
    '        baseURL: https://open.bigmodel.cn/api/anthropic',
    '      bridge:',
    '        baseURL: http://127.0.0.1:8787/v1',
  ].join('\n');
  assert.deepEqual(declaredEgressHosts([patchText]).sort(), ['127.0.0.1:8787', 'open.bigmodel.cn']);
  assertEgressAllowlist([patchText], ['open.bigmodel.cn', '127.0.0.1:8787']);
  assert.throws(
    () => assertEgressAllowlist([patchText], ['open.bigmodel.cn']),
    (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_EGRESS_NOT_ALLOWLISTED',
  );
  assert.throws(
    () => assertEgressAllowlist([patchText], []),
    (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_EGRESS_NOT_ALLOWLISTED',
    '空白名单=fail-closed 拒绝（有出网声明而未配置 allowlist 即拒绝，不是放行）',
  );
  assert.doesNotThrow(() => assertEgressAllowlist([patchText], ['*']), '显式 * 全放行（部署方签署的显式决定）');
  assert.doesNotThrow(() => assertEgressAllowlist(['- id: no-egress\n  config: {}'], []), '无出网声明时无需校验');
});

test('C3：短时凭据租约按环境变量与 TTL 解析；缺失即拒绝', async (t) => {
  const now = { value: 1_000_000 };
  const previous = process.env._HARDENING_PROBE;
  process.env._HARDENING_PROBE = 'synthetic-secret';
  t.after(() => { if (previous === undefined) delete process.env._HARDENING_PROBE; else process.env._HARDENING_PROBE = previous; });
  const lease = staticEnvCredentialSource({ envVar: '_HARDENING_PROBE', ttlMs: 5_000, now: () => now.value });
  const resolved = (await lease.resolve({ runId: 'r', launchId: 'l' })) as { values: Record<string, string>; expiresAt: number };
  assert.equal(resolved.values._HARDENING_PROBE, 'synthetic-secret');
  assert.equal(resolved.expiresAt, 1_005_000);
  const missing = staticEnvCredentialSource({ envVar: '_HARDENING_MISSING_VAR', ttlMs: 5_000, now: () => now.value });
  await assert.rejects(
    (async () => await missing.resolve({ runId: 'r', launchId: 'l' }))(),
    (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_CREDENTIAL_INVALID',
  );
});

test('C1 派发级：workspaceAclGuard 下控制身份可写的目录在 spawn 前拒绝', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hardening-acl-'));
  mkdirSync(join(root, 'profiles', 'worker'), { recursive: true });
  mkdirSync(join(root, 'runs'), { recursive: true });
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: false });
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  service.setExecutor(new ChildProcessWorkerExecutor({
    profile: 'worker',
    dshHome: root,
    workspace: join(root, 'runs'),
    runtimeBundleDigest: 'b'.repeat(64),
    mode: 'child-process',
    runnerPath: resolve('scripts', 'worker-runner.mjs'),
    killTimeoutMs: 15000,
    isolateRunHome: true,
    envAllowlist: [],
    osDomainPolicy: 'development-double',
    workspaceAclGuard: true,
    // Test double: skip artifact-path verification (the refusal under test happens before spawn).
    developmentDouble: true,
  }, exitEvidence(service)));
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const run = service.createRun('listing', '1.0.0', {}, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor).catch(() => undefined);
  const latest = probe(service).runs.get(run.runId);
  assert.equal(latest.snapshot.state, 'FAILED');
  assert.match(String(latest.snapshot.reason), /WORKER_WORKSPACE_ACL_UNSAFE/);
  assert.equal(probe(service).store.attemptGet(probe(service).runs.get(run.runId).snapshot.launchId!)?.state, 'FAILED');
});

test('C2 派发级：补丁声明的白名单外主机在 spawn 前拒绝', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hardening-egress-'));
  mkdirSync(join(root, 'profiles', 'worker'), { recursive: true });
  mkdirSync(join(root, 'runs'), { recursive: true });
  const patchPath = join(root, 'model-route.patch.yml');
  writeFileSync(patchPath, '        baseURL: https://open.bigmodel.cn/api/anthropic\n');
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: false });
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  service.setExecutor(new ChildProcessWorkerExecutor({
    profile: 'worker',
    dshHome: root,
    workspace: join(root, 'runs'),
    patches: [patchPath],
    runtimeBundleDigest: 'b'.repeat(64),
    mode: 'child-process',
    runnerPath: resolve('scripts', 'worker-runner.mjs'),
    killTimeoutMs: 15000,
    isolateRunHome: true,
    envAllowlist: [],
    osDomainPolicy: 'development-double',
    egressAllowlist: ['api.example'],
    developmentDouble: true,
  }, exitEvidence(service)));
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const run = service.createRun('listing', '1.0.0', {}, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor).catch(() => undefined);
  const latest = probe(service).runs.get(run.runId);
  assert.equal(latest.snapshot.state, 'FAILED');
  assert.match(String(latest.snapshot.reason), /WORKER_EGRESS_NOT_ALLOWLISTED/);
});

test('C3 派发级：租约环境变量缺失在 spawn 前拒绝', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hardening-lease-'));
  mkdirSync(join(root, 'profiles', 'worker'), { recursive: true });
  mkdirSync(join(root, 'runs'), { recursive: true });
  const missingVar = '_HARDENING_MISSING_LEASE';
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: false });
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  service.setExecutor(new ChildProcessWorkerExecutor({
    profile: 'worker',
    dshHome: root,
    workspace: join(root, 'runs'),
    runtimeBundleDigest: 'b'.repeat(64),
    mode: 'child-process',
    runnerPath: resolve('scripts', 'worker-runner.mjs'),
    killTimeoutMs: 15000,
    isolateRunHome: true,
    envAllowlist: [missingVar],
    osDomainPolicy: 'development-double',
    credentialSource: staticEnvCredentialSource({ envVar: missingVar, ttlMs: 60_000 }),
    developmentDouble: true,
  }, exitEvidence(service)));
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const run = service.createRun('listing', '1.0.0', {}, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor).catch(() => undefined);
  const latest = probe(service).runs.get(run.runId);
  assert.equal(latest.snapshot.state, 'FAILED');
  assert.match(String(latest.snapshot.reason), /WORKER_CREDENTIAL_INVALID/);
});

test('B2：终态运行把 run→知识版本聚合推给知识服务（HTTP 通道存在时）', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hardening-usage-'));
  const knowledgePath = join(root, 'platform', 'knowledge.sqlite');
  const knowledge = new KnowledgeService(knowledgePath, {
    safetyChecker: createApprovedAbstractionChecker([{
      abstraction: safeSeed('acme.method').abstraction,
      topics: safeSeed('acme.method').topics,
    }]),
  });
  const captured = knowledge.capture({ pluginId: 'kn-p', orgId: 'acme', region: 'eu' }, safeSeed('acme.method'));
  knowledge.registerValidator('kn-p', {
    id: 'suite-acme', version: '1', knowledgeIds: [captured.knowledgeId],
    coverage: [{ knowledgeId: captured.knowledgeId, candidateDigest: captured.contentDigest, claims: [...(captured.claims ?? [])] }],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_r, c) => c.input,
  });
  await knowledge.validate({ pluginId: 'kn-p', orgId: 'acme', region: 'eu' }, captured.knowledgeId, captured.revision, 'suite-acme', validatorPrincipal);

  const pushed: Array<{ runId: string; usages: Array<{ knowledgeId: string; revision: number; outcome: string }> }> = [];
  // 测试替身同时把聚合写进真实知识服务（等价于服务端 /usage/run 的落账），断言两条腿都有证据。
  const fakeAccess = {
    recordRunUsage: async (input: { runId: string; usages: Array<{ knowledgeId: string; revision: number; outcome: string }> }) => {
      pushed.push(input);
      return knowledge.recordRunKnowledgeUsage({ actorId: 'service:control', kind: 'service' }, {
        runId: input.runId,
        usages: input.usages as Array<{ knowledgeId: string; revision: number; outcome: 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN' }>,
      });
    },
  } as unknown as KnowledgeAccess;

  const service = new PlatformControlService(join(root, 'control.sqlite'), {
    kind: 'idle',
    async dispatch(input: { launchId?: string }) {
      return { launchId: input.launchId ?? 'launch-idle', fencingToken: 1, process: { pid: process.pid, identity: 'test', mode: 'in-process' as const } };
    },
    async cancel() { return true; },
  }, undefined, { requireArtifacts: false });
  t.after(() => { service.close(); knowledge.close(); rmSync(root, { recursive: true, force: true }); });
  service.setKnowledgeAccess(fakeAccess);
  configureControlService(service, { knowledgeStorePath: knowledgePath });
  const base = draft('kn-app');
  service.registerApp({ ...base, descriptor: { ...base.descriptor, knowledgePluginId: 'kn-p' } }, operator);
  service.setDefaultRelease('kn-app', '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork({ projectId: 'SYN-001', appId: 'kn-app', appVersion: '1.0.0', title: 't' }, operator);
  const run = service.createWorkRun(work.workId, {}, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  console.log('DEBUG knowledge=', JSON.stringify(probe(service).runs.get(run.runId).knowledge));
  probe(service).runs.apply(run.runId, { type: 'fail', reason: 'SYNTHETIC_FAILURE' }, probe(service).runs.get(run.runId).snapshot.revision, supervisor.actorId);

  await new Promise((done) => setTimeout(done, 50));
  // A2：终态入队，replayKnowledgeUsage 重放后才推送（不再 fire-and-forget）。
  await service.replayKnowledgeUsage();
  assert.equal(pushed.length, 1, '终态入队后重放触发一次推送');
  assert.equal(pushed[0].runId, run.runId);
  assert.ok(pushed[0].usages.some((u) => u.knowledgeId === 'acme.method' && u.revision === captured.revision && u.outcome === 'FAILED'));
  const report = knowledge.evaluationReport({ ...operator, orgId: 'acme', region: 'eu' }, { pluginId: 'kn-p' });
  const item = report.items.find((entry) => entry.knowledgeId === 'acme.method');
  assert.equal(item?.runUsage.runs, 1);
  assert.equal(item?.runUsage.failed, 1);
  assert.equal(item?.runUsage.failureRate, 1);
  // 绑定摘要仍可由文件口复算（既有合同不回归）。
  assert.ok(readSnapshot(knowledgePath, { pluginId: 'kn-p', projectId: 'SYN-001', orgId: 'acme', region: 'eu' }));
});