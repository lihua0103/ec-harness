/** H06-02：第二 Runtime 与并行——合成双适配器的并行、取消/超时、退出证明、
 *  epoch 拒旧、checkpoint 残留、失败单域隔离与终态越界防护。
 *
 *  范围（E 级，工程可证）：仅用内存合成适配器（SyntheticSecondaryRuntime + 等价的
 *  合成 primary）验证 H06-02 的并行与隔离语义。两个适配器各自持有独立 launch 台账、
 *  取消事实与退出证明，不启动真实进程、不读写真实文件、不联网。
 *
 *  不在本文件证明（T 级 / H06-03）：真实第二 Runtime 的许可证、SBOM、供应链核验、
 *  真宿主进程树/远端退出证据、应用锁真实切换、模型记忆/缓存/日志/文件残留的真实检索。
 *  这些需要真宿主与法务/供应链签署，本测试不生成任何「许可证已审」「SBOM 已批」记录。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADAPTER_EVENT_KINDS,
  ADAPTER_FORBIDDEN_EVENT_KINDS,
  exitProofSufficient,
  validateAdapterEvent,
  validateRuntimeAdapter,
  type AdapterEvent,
  type AdapterEventKind,
  type AdapterExitProof,
  type AdapterLaunchSpec,
  type RuntimeAdapter,
} from '../src/runtime-adapter.ts';
import { SyntheticSecondaryRuntime } from '../src/runtime-adapter-secondary.ts';

interface SimulatedDomain {
  runId: string;
  launchEpoch: number;
  events: AdapterEvent[];
  cancelled: boolean;
  closed: boolean;
  checkpointCleared: boolean;
}

/** 合成 primary：与 secondary 等价的第二个合同实现。
 *
 *  故意独立实现（独立台账/前缀/取消状态），用于证明统一合同可同时容纳两个实现，
 *  且各自的事件与证明不会串域。仍然只是内存域，没有任何真实副作用。 */
class SyntheticPrimaryRuntime implements RuntimeAdapter {
  readonly id = 'synthetic-primary-runtime';
  readonly version = '1.0.0';
  readonly proofKind: 'runtime-process' = 'runtime-process';
  private readonly domains = new Map<string, SimulatedDomain>();
  private sequence = 0;

  async start(spec: AdapterLaunchSpec): Promise<{ launchId: string }> {
    this.sequence += 1;
    const launchId = `primary-launch-${this.sequence}`;
    this.domains.set(launchId, {
      runId: spec.runId,
      launchEpoch: spec.launchEpoch,
      events: [
        this.event('started', spec),
        this.event('progress', spec, { phase: 'boot' }),
      ],
      cancelled: false,
      closed: false,
      checkpointCleared: false,
    });
    return { launchId };
  }

  async *emit(launchId: string): AsyncIterable<AdapterEvent> {
    const domain = this.domains.get(launchId);
    if (!domain) return;
    for (const event of [...domain.events]) yield event;
  }

  async cancel(launchId: string, reason: string): Promise<void> {
    const domain = this.domains.get(launchId);
    if (!domain) return;
    domain.cancelled = true;
    // 取消是事实而不是终态；终态仍由 Control 依据退出证明裁定。
    domain.events.push(this.event('progress', domain, { cancelled: true, reason }));
  }

  async reconcile(launchId: string): Promise<{ alive: boolean; unproven: string[] }> {
    const domain = this.domains.get(launchId);
    if (!domain) return { alive: false, unproven: ['DOMAIN_UNKNOWN'] };
    if (!domain.closed) return { alive: true, unproven: [] };
    return { alive: false, unproven: domain.checkpointCleared ? [] : ['CHECKPOINT_RESIDUAL'] };
  }

  async close(launchId: string): Promise<AdapterExitProof> {
    const domain = this.domains.get(launchId);
    // 未知 launch 不得假报退出。
    if (!domain) return { outcome: 'UNKNOWN', proofKind: 'none' };
    domain.closed = true;
    domain.events.push(this.event('exited', domain, { exitCode: domain.cancelled ? 1 : 0 }));
    return {
      outcome: domain.cancelled ? 'CANCELLED' : 'EXITED',
      proofKind: 'runtime-process',
      exitCode: domain.cancelled ? 1 : 0,
    };
  }

  async checkpoint(launchId: string): Promise<{ cleared: boolean; residual: string[] }> {
    const domain = this.domains.get(launchId);
    if (!domain) return { cleared: false, residual: ['DOMAIN_UNKNOWN'] };
    domain.checkpointCleared = true;
    return { cleared: true, residual: [] };
  }

  private event(kind: AdapterEventKind, origin: { runId: string; launchEpoch: number }, detail?: Record<string, unknown>): AdapterEvent {
    if (!(ADAPTER_EVENT_KINDS as readonly string[]).includes(kind)) {
      throw new Error(`ADAPTER_EVENT_UNKNOWN_KIND:${kind}`);
    }
    return {
      kind,
      runId: origin.runId,
      launchEpoch: origin.launchEpoch,
      at: new Date().toISOString(),
      ...(detail !== undefined ? { detail } : {}),
    };
  }
}

/** 合成 launch spec：挂载点/输出/取消信号均为内存占位路径，不触碰真实文件系统。 */
const spec = (runId: string, launchEpoch = 1): AdapterLaunchSpec => ({
  runId,
  launchEpoch,
  inputMounts: [`/synthetic/inputs/${runId}`],
  outputDir: `/synthetic/outputs/${runId}`,
  allowedNetwork: [],
  cancelSignalPath: `/synthetic/control/${runId}.cancel`,
});

/** 有界等待：内存动作也设超时，防止适配器挂起把并行调度拖死。 */
const withTimeout = async <T>(work: Promise<T>, ms: number, label: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`TIMEOUT:${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

const collect = async (adapter: RuntimeAdapter, launchId: string): Promise<AdapterEvent[]> => {
  const events: AdapterEvent[] = [];
  for await (const event of adapter.emit(launchId)) events.push(event);
  return events;
};

/** Control 侧 epoch 门：只接受与当前 launch 一致的 runId/epoch，旧 epoch 事件不得外借。 */
const epochGate = (
  event: Pick<AdapterEvent, 'runId' | 'launchEpoch'>,
  current: Pick<AdapterLaunchSpec, 'runId' | 'launchEpoch'>,
): string | undefined => {
  if (event.runId !== current.runId) return 'RUN_MISMATCH';
  if (event.launchEpoch !== current.launchEpoch) return 'EPOCH_STALE';
  return undefined;
};

/** 事件流自检：全部合法、非终态、且 runId/epoch 只属于本 launch。 */
const assertOwnedEvents = (
  events: AdapterEvent[],
  expected: Pick<AdapterLaunchSpec, 'runId' | 'launchEpoch'>,
  label: string,
): void => {
  assert.ok(events.length >= 2, `${label} 至少应有 started/progress 两条观察事实`);
  for (const event of events) {
    assert.equal(validateAdapterEvent(event), undefined, `${label} 事件必须合法：${event.kind}`);
    assert.ok(
      (ADAPTER_EVENT_KINDS as readonly string[]).includes(event.kind),
      `${label} 事件类型必须在允许清单内：${event.kind}`,
    );
    assert.ok(
      !(ADAPTER_FORBIDDEN_EVENT_KINDS as readonly string[]).includes(event.kind),
      `${label} 适配器不得上报终态类事件：${event.kind}`,
    );
    assert.equal(epochGate(event, expected), undefined, `${label} 事件串域：${JSON.stringify(event)}`);
  }
};

test('H06-02：两个适配器不同 Run 并行启动，事件按 runId 隔离不串扰', async () => {
  const secondary = new SyntheticSecondaryRuntime();
  const primary = new SyntheticPrimaryRuntime();
  const runA = spec('run-h0602-alpha');
  const runB = spec('run-h0602-beta');

  const [launchA, launchB] = await Promise.all([
    withTimeout(secondary.start(runA), 1000, 'secondary.start'),
    withTimeout(primary.start(runB), 1000, 'primary.start'),
  ]);
  assert.notEqual(launchA.launchId, launchB.launchId, '两个适配器各自分配 launchId');

  const [eventsA, eventsB] = await Promise.all([
    collect(secondary, launchA.launchId),
    collect(primary, launchB.launchId),
  ]);
  assertOwnedEvents(eventsA, runA, 'secondary/alpha');
  assertOwnedEvents(eventsB, runB, 'primary/beta');
  assert.equal(eventsA.filter((event) => event.runId === runB.runId).length, 0, 'A 的事件流不得出现 B 的 runId');
  assert.equal(eventsB.filter((event) => event.runId === runA.runId).length, 0, 'B 的事件流不得出现 A 的 runId');

  // 重复消费只回放本域台账快照，不会扩张对方事件流。
  assert.deepEqual(await collect(secondary, launchA.launchId), eventsA);
  assert.deepEqual(await collect(primary, launchB.launchId), eventsB);

  // 两个实现都满足 H06-01 统一合同。
  assert.deepEqual(validateRuntimeAdapter(secondary), []);
  assert.deepEqual(validateRuntimeAdapter(primary), []);
});

test('H06-02：取消后 close 为 CANCELLED 且不构成成功；另一 launch 不受影响', async () => {
  const secondary = new SyntheticSecondaryRuntime();
  const runA = spec('run-h0602-cancel-a');
  const runB = spec('run-h0602-cancel-b');
  const launchA = await secondary.start(runA);
  const launchB = await secondary.start(runB);

  await withTimeout(secondary.cancel(launchA.launchId, 'operator-cancel'), 1000, 'cancel-a');
  // 取消只是请求，不是退出事实：A 尚未 close 时不得声称已退出。
  assert.equal((await secondary.reconcile(launchA.launchId)).alive, true, 'cancel 不等于 exit');
  const proofA = await withTimeout(secondary.close(launchA.launchId), 1000, 'close-a');
  assert.equal(proofA.outcome, 'CANCELLED');
  assert.equal(proofA.proofKind, 'runtime-process');
  assert.equal(exitProofSufficient(proofA, 'runtime-process'), false, 'CANCELLED 不构成成功');
  assert.equal(exitProofSufficient(proofA, 'os-domain'), false, 'CANCELLED 也不满足更强证明');

  // A 的取消+关闭不影响 B：B 仍活着，可独立取消并拿到自己的退出证明。
  assert.equal((await secondary.reconcile(launchB.launchId)).alive, true, 'A 的关闭不得波及 B');
  await withTimeout(secondary.cancel(launchB.launchId, 'timeout-budget-exceeded'), 1000, 'cancel-b');
  const proofB = await withTimeout(secondary.close(launchB.launchId), 1000, 'close-b');
  assert.equal(proofB.outcome, 'CANCELLED');
  assert.equal(proofB.proofKind, 'runtime-process', 'B 仍有真实退出证明，不是 UNKNOWN');
  assert.equal(exitProofSufficient(proofB, 'runtime-process'), false);

  // 两个域各自留证，互不改写。
  assert.equal((await secondary.reconcile(launchA.launchId)).alive, false);
  const eventsB = await collect(secondary, launchB.launchId);
  assertOwnedEvents(eventsB, runB, 'cancel/beta');
  assert.ok(eventsB.some((event) => event.detail?.cancelled === true), 'B 的取消事实应记在 B 自己的事件流');
  assert.equal(eventsB.filter((event) => event.runId === runA.runId).length, 0);
});

test('H06-02：退出证明以 close 为界——关闭前 alive、关闭后不 alive，未知 launch 不假报退出', async () => {
  for (const adapter of [new SyntheticSecondaryRuntime(), new SyntheticPrimaryRuntime()] as const) {
    const launch = await adapter.start(spec(`run-h0602-proof-${adapter.id}`));

    const before = await adapter.reconcile(launch.launchId);
    assert.equal(before.alive, true, `${adapter.id} 未 close 时不得声称已退出`);

    const proof = await adapter.close(launch.launchId);
    assert.equal(proof.outcome, 'EXITED');
    assert.equal(proof.proofKind, 'runtime-process');
    assert.equal(exitProofSufficient(proof, 'runtime-process'), true);

    const after = await adapter.reconcile(launch.launchId);
    assert.equal(after.alive, false, `${adapter.id} close 后对账必须不 alive`);

    // 未知 launch：既无进程也无证明，只能报 UNKNOWN，不能伪造退出。
    const unknownProof = await adapter.close('launch-does-not-exist');
    assert.deepEqual(unknownProof, { outcome: 'UNKNOWN', proofKind: 'none' });
    assert.equal(exitProofSufficient(unknownProof, 'runtime-process'), false);
    assert.ok(
      (await adapter.reconcile('launch-does-not-exist')).unproven.includes('DOMAIN_UNKNOWN'),
      `${adapter.id} 未知域必须被标为无法证实`,
    );
  }
});

test('H06-02：不同 launchEpoch 并行，事件 epoch 各归其 spec，旧 epoch 被 Control 门拒绝', async () => {
  const primary = new SyntheticPrimaryRuntime();
  const current = spec('run-h0602-epoch', 7);
  const other = spec('run-h0602-epoch-other', 2);
  const [launchCurrent, launchOther] = await Promise.all([
    primary.start(current),
    primary.start(other),
  ]);

  const eventsCurrent = await collect(primary, launchCurrent.launchId);
  const eventsOther = await collect(primary, launchOther.launchId);
  assertOwnedEvents(eventsCurrent, current, 'epoch-7');
  assertOwnedEvents(eventsOther, other, 'epoch-2');
  assert.ok(eventsCurrent.every((event) => event.launchEpoch === 7), '当前 launch 事件只能带 epoch 7');
  assert.ok(eventsOther.every((event) => event.launchEpoch === 2), '另一 launch 事件只能带 epoch 2');
  assert.equal(eventsCurrent.filter((event) => event.launchEpoch === 2).length, 0, 'epoch 不得混用');

  // Control 侧 epoch 门：结构合法的旧 epoch 事件也不得被当成本次 launch 的事实。
  const stale: AdapterEvent = { ...eventsCurrent[0], launchEpoch: 6 };
  assert.equal(validateAdapterEvent(stale), undefined, '旧 epoch 事件结构仍然合法');
  assert.equal(epochGate(stale, current), 'EPOCH_STALE', '旧 epoch 必须被拒，防止迟到的旧事件续命');
  assert.equal(epochGate(eventsCurrent[0], current), undefined);
  assert.equal(epochGate(eventsCurrent[0], other), 'RUN_MISMATCH');
});

test('H06-02：checkpoint 证明正文擦除；未 checkpoint 的残留被 reconcile 识别', async () => {
  const secondary = new SyntheticSecondaryRuntime();
  const launch = await secondary.start(spec('run-h0602-checkpoint'));

  const beforeClose = await secondary.reconcile(launch.launchId);
  assert.equal(beforeClose.alive, true, '未关闭前域仍活着');

  const proof = await secondary.close(launch.launchId);
  assert.equal(proof.outcome, 'EXITED');

  const residual = await secondary.reconcile(launch.launchId);
  assert.equal(residual.alive, false);
  assert.ok(residual.unproven.includes('CHECKPOINT_RESIDUAL'), '未擦除正文时必须报残留，不能静默放过');

  const cleared = await secondary.checkpoint(launch.launchId);
  assert.deepEqual(cleared, { cleared: true, residual: [] });

  const after = await secondary.reconcile(launch.launchId);
  assert.equal(after.alive, false);
  assert.deepEqual(after.unproven, [], '擦除完成后才允许 unproven 为空');

  // 未知 launch 不得假报已擦除。
  assert.deepEqual(
    await secondary.checkpoint('launch-does-not-exist'),
    { cleared: false, residual: ['DOMAIN_UNKNOWN'] },
  );
});

test('H06-02：失败单域隔离——A 取消+close 失败，B 与新 Run 仍正常 EXITED', async () => {
  const secondary = new SyntheticSecondaryRuntime();
  const primary = new SyntheticPrimaryRuntime();
  const failedSpec = spec('run-h0602-failed-domain');
  const healthySpec = spec('run-h0602-healthy-domain');
  const failed = await secondary.start(failedSpec);
  const healthy = await primary.start(healthySpec);

  // A 域失败：取消 → close 得 CANCELLED，退出证明不足以判成功。
  await secondary.cancel(failed.launchId, 'operator-cancel-failed-domain');
  const failedProof = await secondary.close(failed.launchId);
  assert.equal(failedProof.outcome, 'CANCELLED');
  assert.equal(exitProofSufficient(failedProof, 'runtime-process'), false);

  // B 域全程正常：未出现取消事实，close 得 EXITED 且证明充分。
  const healthyEvents = await collect(primary, healthy.launchId);
  assertOwnedEvents(healthyEvents, healthySpec, 'healthy');
  assert.ok(healthyEvents.every((event) => event.detail?.cancelled !== true), '健康域不得出现取消事实');
  const healthyProof = await primary.close(healthy.launchId);
  assert.equal(healthyProof.outcome, 'EXITED');
  assert.equal(healthyProof.proofKind, 'runtime-process');
  assert.equal(exitProofSufficient(healthyProof, 'runtime-process'), true);
  assert.equal((await primary.reconcile(healthy.launchId)).alive, false);

  // 回滚语义：失败候选被禁新派发并清理相关域；健康适配器仍接新 Run，且新域必须另行留证。
  const next = await primary.start(spec('run-h0602-after-failure'));
  const nextProof = await primary.close(next.launchId);
  assert.equal(nextProof.outcome, 'EXITED');
  assert.equal(exitProofSufficient(nextProof, 'runtime-process'), true);

  // 失败域的历史事实保持不变。
  assert.equal((await secondary.reconcile(failed.launchId)).alive, false);
  assert.deepEqual((await secondary.checkpoint(failed.launchId)), { cleared: true, residual: [] });
});

test('H06-02：适配器不得越界裁定终态——终态事件类型一律拒绝，实际事件流只含观察事实', async () => {
  for (const kind of ADAPTER_FORBIDDEN_EVENT_KINDS) {
    assert.equal(
      validateAdapterEvent({ kind, runId: 'run-h0602-guard', launchEpoch: 1 }),
      'ADAPTER_EVENT_TERMINAL_FORBIDDEN',
      `${kind} 只能由 Control 裁定，适配器不得上报`,
    );
  }

  const adapters: RuntimeAdapter[] = [new SyntheticSecondaryRuntime(), new SyntheticPrimaryRuntime()];
  for (const adapter of adapters) {
    const run = spec(`run-h0602-guard-${adapter.id}`);
    const { launchId } = await adapter.start(run);
    await adapter.cancel(launchId, 'guard-probe');
    await adapter.close(launchId);
    const events = await collect(adapter, launchId);
    assertOwnedEvents(events, run, `guard/${adapter.id}`);
    assert.ok(events.some((event) => event.kind === 'exited'), '退出是观察事实，可以上报');
  }
});
