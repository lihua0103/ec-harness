// ISO-02 容器隔离：运行时探测（docker→podman→wsl，全不可用记 none）与最小试点三态结论
// （PASS/FAIL/UNVERIFIED），试点结论按 ISO-01 同一张 isolation_evidence 表落库，路由沿用
// 既有鉴权（GET metrics.read / POST run.reconcile）。本机无运行时不得伪造成 PASS。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import { AuthorizationError, type Principal } from '../src/policy.js';
import { applyIsolationSchema } from '../src/isolation/isolation-schema.js';
import { createIsolationEvidenceService } from '../src/isolation/isolation-evidence-service.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import {
  defaultContainerRuntimeRunner,
  probeContainerRuntime,
  type ContainerRuntimeRunner,
} from '../src/isolation/container-runtime.js';
import {
  CONTAINER_PILOT_EVIDENCE_REF,
  runContainerPilot,
} from '../src/isolation/container-pilot.js';

const AT = '2026-12-12T00:00:00.000Z';
const operator: Principal = { actorId: 'dev:iso02-operator', kind: 'operator' };

/** 记录调用顺序的假 runner：按命令名返回预置输出，未预置的返回 undefined（模拟命令不可用）。 */
const fakeRunner = (outputs: Record<string, string | undefined>): { run: ContainerRuntimeRunner; calls: string[] } => {
  const calls: string[] = [];
  return {
    calls,
    run: (file) => {
      calls.push(file);
      return outputs[file];
    },
  };
};

test('探测：docker 可用即返回 docker 与版本，不再试 podman/wsl', (t) => {
  const { run, calls } = fakeRunner({ docker: 'Docker version 27.0.3, build abc\n' });
  const probe = probeContainerRuntime(run);
  assert.deepEqual(probe, { kind: 'docker', available: true, version: 'Docker version 27.0.3, build abc' });
  assert.deepEqual(calls, ['docker'], 'docker 命中后短路');
});

test('探测：docker 缺失时退到 podman / wsl，全不可用返回 none 并写明原因', (t) => {
  const podman = fakeRunner({ podman: 'podman version 5.0.0' });
  assert.equal(probeContainerRuntime(podman.run).kind, 'podman');
  assert.deepEqual(podman.calls, ['docker', 'podman']);

  const wsl = fakeRunner({ wsl: '  NAME            STATE           VERSION\n* Ubuntu          Running         2\n' });
  const wslProbe = probeContainerRuntime(wsl.run);
  assert.equal(wslProbe.kind, 'wsl');
  assert.equal(wslProbe.version, 'WSL 发行版 1 个');

  const none = fakeRunner({});
  const noneProbe = probeContainerRuntime(none.run);
  assert.deepEqual(noneProbe.kind, 'none');
  assert.equal(noneProbe.available, false);
  assert.match(noneProbe.reason ?? '', /本机无容器运行时.*均不可用/);
  assert.deepEqual(none.calls, ['docker', 'podman', 'wsl']);
});

test('默认 runner 对不存在的命令不抛异常，按不可用返回 undefined', (t) => {
  assert.equal(defaultContainerRuntimeRunner('dsh-no-such-runtime-binary', ['--version']), undefined);
});

test('试点：有运行时跑最小负载，无网络/只读/非 root 且输出 1 才 PASS', (t) => {
  const { run, calls } = fakeRunner({ docker: '1\n' });
  const result = runContainerPilot({ kind: 'docker', available: true, version: 'Docker version 27.0.3' }, { run });
  assert.equal(result.outcome, 'PASS');
  assert.equal(result.evidenceRef, CONTAINER_PILOT_EVIDENCE_REF);
  assert.deepEqual(calls, ['docker']);
  assert.match(result.detail, /docker 试点通过/);
});

test('试点：命令失败或输出不是 1 记 FAIL，不伪造通过', (t) => {
  const failed = runContainerPilot(
    { kind: 'podman', available: true },
    { run: () => undefined },
  );
  assert.equal(failed.outcome, 'FAIL');
  assert.match(failed.detail, /podman 试点未成功/);

  const wrongOutput = runContainerPilot(
    { kind: 'docker', available: true },
    { run: () => '0\n' },
  );
  assert.equal(wrongOutput.outcome, 'FAIL');
  assert.match(wrongOutput.detail, /输出不是 1/);
});

test('试点：无运行时记 UNVERIFIED 并写明原因，不尝试安装', (t) => {
  const result = runContainerPilot({
    kind: 'none',
    available: false,
    reason: '本机无容器运行时：docker --version、podman --version、wsl -l -v 均不可用',
  });
  assert.equal(result.outcome, 'UNVERIFIED');
  assert.match(result.detail, /本机无容器运行时/);
  assert.equal(result.evidenceRef, CONTAINER_PILOT_EVIDENCE_REF);
});

test('路由：GET 探测、POST 试点落库，未授权回 403', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-iso02-'));
  const db = openFixtureDb(t);
  applyIsolationSchema(db);
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  const api: RunningWorkbenchApi = await startWorkbenchServer({
    service,
    authenticate: (_req: IncomingMessage) => operator,
    isolationEvidence: createIsolationEvidenceService({ db, now: () => AT, probes: () => ({}) }),
    containerRuntime: {
      probe: () => ({ kind: 'docker', available: true, version: 'Docker version 27.0.3' }),
      pilot: () => ({ outcome: 'PASS', detail: 'docker 试点通过', evidenceRef: CONTAINER_PILOT_EVIDENCE_REF }),
    },
  });
  const denied: RunningWorkbenchApi = await startWorkbenchServer({
    service,
    authenticate: () => { throw new AuthorizationError('AUTHORIZATION_DENIED'); },
  });
  const call = async (base: string, method: string, path: string) => {
    const response = await fetch(`${base}${path}`, { method });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : null };
  };
  try {
    const probed = await call(api.url, 'GET', '/api/isolation/container-probe');
    assert.equal(probed.status, 200);
    assert.equal(probed.body?.kind, 'docker');
    assert.equal(probed.body?.available, true);

    const piloted = await call(api.url, 'POST', '/api/isolation/container-pilot');
    assert.equal(piloted.status, 200);
    assert.equal(piloted.body?.outcome, 'PASS');
    assert.equal(piloted.body?.evidenceRef, CONTAINER_PILOT_EVIDENCE_REF);

    const row = db.prepare(
      "SELECT ok, evidence FROM isolation_evidence WHERE evidence_name = 'container-pilot'",
    ).get() as Record<string, unknown>;
    assert.equal(Number(row.ok), 1, '试点结论落既有 isolation_evidence');
    assert.match(String(row.evidence), /docker 试点通过/);

    // 试点行不属于 ISO-01 三项：取证查询仍只读三项，不混入第四行。
    const evidence = await call(api.url, 'GET', '/api/isolation/evidence');
    assert.equal(evidence.status, 200);
    assert.equal((evidence.body?.items as unknown[]).length, 0);

    const forbidden = await call(denied.url, 'GET', '/api/isolation/container-probe');
    assert.equal(forbidden.status, 403);
  } finally {
    await api.close();
    await denied.close();
    service.close();
    closeFixtureDb(db);
    await rm(root, { recursive: true, force: true });
  }
});
