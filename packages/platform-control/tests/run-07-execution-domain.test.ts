/** RUN-07 — 受管 Run 与原生会话两个执行域的治理边界（ADR-0014 第 4 节）。
 *
 *  两个执行域不得交叉：受管 Run 只能由受管域派发，原生会话不得写入受管 Run 事实，同域放行。
 *  违规一律是稳定码 RUN_EXECUTION_DOMAIN_VIOLATION，且拒绝本身留审计；这里只驱动守卫与接线层，
 *  不真的启动 worker 或原生会话。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunKnowledgeBindingResult } from '../src/service.js';
import {
  assertDomainDispatch,
  assertDomainWrite,
  domainOfRun,
  EXECUTION_DOMAINS,
  RUN_EXECUTION_DOMAIN_VIOLATION,
} from '../src/execution-domain.js';
import {
  createBindKnowledgeHandlerPorts,
  type BindKnowledgeWiringDeps,
} from '../src/run-command/bind-knowledge-wiring.js';
import { DshProfileExecutor } from '../src/worker.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:run07', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:run07', kind: 'service' };
const isViolation = (error: unknown) =>
  error instanceof PlatformError && error.code === RUN_EXECUTION_DOMAIN_VIOLATION;

const binding: RunKnowledgeBindingResult = {
  bindId: 'bind-run07',
  bindDigest: 'b'.repeat(64),
  bindingEpoch: 1,
  snapshotDigest: 'c'.repeat(64),
  total: 0,
  issuedAt: '2026-12-12T00:00:00.000Z',
  validUntil: '2026-12-13T00:00:00.000Z',
  pluginId: 'plugin-run07',
};

class NeverExecutor implements RunExecutor {
  readonly kind = 'never';
  async dispatch(): Promise<never> {
    throw new Error('the domain guard must refuse before any executor launches');
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

/** 构造一个已入队受管 Run 的最小控制面。 */
const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'run07-domain-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new NeverExecutor());
  const record = service.registerApp(draft('listing'), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork(
    { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: 'RUN-07' },
    operator,
  );
  return { root, service, plan: record.plan, workId: work.workId };
};

test('RUN-07: a managed run dispatched from the native session domain is refused before launch', async () => {
  const ctx = await setup();
  try {
    const run = ctx.service.createWorkRun(ctx.workId, {}, operator);
    await assert.rejects(
      ctx.service.dispatchRun(run.runId, run.snapshot.revision, supervisor, 'native'),
      isViolation,
    );
    // 拒绝发生在派发槽与 spawn 之前：Run 仍是 QUEUED，没有 attempt。
    assert.equal(ctx.service.getRun(run.runId, operator).snapshot.state, 'QUEUED');
    assert.equal(ctx.service.attempts(run.runId, operator).length, 0);
  } finally {
    ctx.service.close();
    await rm(ctx.root, { recursive: true, force: true });
  }
});

test('RUN-07: the refusal is audited with the two domains and the run target', async () => {
  const ctx = await setup();
  try {
    const run = ctx.service.createWorkRun(ctx.workId, {}, operator);
    await assert.rejects(
      ctx.service.dispatchRun(run.runId, run.snapshot.revision, supervisor, 'native'),
      isViolation,
    );
    const entry = ctx.service
      .audit(0, 100, operator)
      .items.find((item) => item.action === RUN_EXECUTION_DOMAIN_VIOLATION);
    assert.ok(entry, 'the violation is a durable audit fact, not just an exception');
    assert.equal(entry.target, run.runId);
    assert.deepEqual(entry.details, {
      domain: 'native',
      runDomain: 'managed',
      state: 'QUEUED',
      requestKind: 'dispatch',
    });
  } finally {
    ctx.service.close();
    await rm(ctx.root, { recursive: true, force: true });
  }
});

test('RUN-07: a native session write-back to managed run facts is refused and audited', () => {
  const applied: string[] = [];
  const audited: Array<Record<string, unknown>> = [];
  const deps: BindKnowledgeWiringDeps = {
    bind: () => {
      throw new Error('the write guard must refuse before any binding request');
    },
    apply: (runId) => {
      applied.push(runId);
      return 'APPLIED';
    },
    failRun: () => {
      throw new Error('the write guard must not fail the run');
    },
    audit: (event) => {
      audited.push(event);
    },
    executionDomain: 'native',
    runDomain: () => 'managed',
    backoffMs: () => 1000,
    now: () => '2026-12-12T00:00:00.000Z',
  };
  const ports = createBindKnowledgeHandlerPorts(deps);
  assert.throws(() => ports.applyBinding('run-managed', 1, binding), isViolation);
  assert.deepEqual(applied, [], 'no managed run fact was written');
  assert.equal(audited.length, 1);
  assert.equal(audited[0]?.event, RUN_EXECUTION_DOMAIN_VIOLATION);
  assert.equal(audited[0]?.runId, 'run-managed');
  assert.equal(audited[0]?.domain, 'native');
  assert.equal(audited[0]?.runDomain, 'managed');
});

test('RUN-07: same-domain dispatch and write pass; the cross-domain matrix is closed', () => {
  // 同域放行。
  assert.doesNotThrow(() => assertDomainDispatch({}, 'managed'));
  assert.doesNotThrow(() => assertDomainWrite({ executionDomain: 'native' }, 'native'));
  const applied: string[] = [];
  const ports = createBindKnowledgeHandlerPorts({
    bind: () => ({ kind: 'invalid', code: 'unused' }),
    apply: (runId) => {
      applied.push(runId);
      return 'SAME';
    },
    failRun: () => undefined,
    audit: () => undefined,
    executionDomain: 'managed',
    runDomain: () => 'managed',
    backoffMs: () => 1000,
    now: () => '2026-12-12T00:00:00.000Z',
  });
  assert.equal(ports.applyBinding('run-same', 1, binding), 'APPLIED');
  assert.deepEqual(applied, ['run-same']);

  // 跨域矩阵：受管域不派发/不写原生会话事实，原生域不派发/不写受管 Run 事实。
  assert.throws(() => assertDomainDispatch({ executionDomain: 'native' }, 'managed'), isViolation);
  assert.throws(() => assertDomainDispatch({ executionDomain: 'native' }, 'native'), isViolation);
  assert.throws(() => assertDomainWrite({ executionDomain: 'native' }, 'managed'), isViolation);
  assert.throws(() => assertDomainWrite({}, 'native'), isViolation);
  // 缺省域是受管；未声明的其他值不是缺省，而是违规。
  assert.deepEqual([...EXECUTION_DOMAINS], ['managed', 'native']);
  assert.equal(domainOfRun({}), 'managed');
  assert.equal(domainOfRun({ executionDomain: 'native' }), 'native');
  assert.throws(() => domainOfRun({ executionDomain: 'shared' }), isViolation);
});

test('RUN-07: a native-domain worker refuses to execute a managed run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'run07-worker-'));
  try {
    const executor = new DshProfileExecutor(
      {
        profile: 'locked-run07',
        dshHome: join(root, 'home'),
        workspace: join(root, 'workspace'),
        runtimeBundleDigest: 'd'.repeat(64),
        governanceDomain: 'native',
      },
      {
        async create() {
          throw new Error('the domain guard must refuse before a harness is created');
        },
      },
    );
    await assert.rejects(
      executor.dispatch({
        run: { runId: 'run-managed', snapshot: { state: 'QUEUED' } },
        plan: {},
      } as unknown as Parameters<RunExecutor['dispatch']>[0]),
      isViolation,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
