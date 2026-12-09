/** H06-02：第二 Runtime 适配器（合成参考实现，不接真实外部 Runtime）。
 *
 *  用途：证明"统一适配合同可容纳第二个实现，且失败隔离到单域"。
 *  本适配器只在**进程内**模拟一个独立的执行域（自有 launch 台账、自有取消信号、
 *  自有退出证明），不接触真实文件/网络/子进程；真实第二 Runtime 的许可证、SBOM、
 *  供应链核验与真宿主并行证据属 T 级，需法务/供应链签署（见 H06-03 登记）。
 *
 *  合同遵守：
 *  - 只上报 ADAPTER_EVENT_KINDS，绝不裁定终态（终态由 Control 决定）；
 *  - 六动作齐备（start/emit/cancel/reconcile/close/checkpoint）；
 *  - 退出证明诚实：未真正退出时返回 UNKNOWN，不假报成功。 */
import {
  ADAPTER_EVENT_KINDS,
  type AdapterEvent,
  type AdapterEventKind,
  type AdapterExitProof,
  type AdapterLaunchSpec,
  type RuntimeAdapter,
} from './runtime-adapter.js';

interface SimulatedDomain {
  runId: string;
  launchEpoch: number;
  events: AdapterEvent[];
  cancelled: boolean;
  closed: boolean;
  checkpointCleared: boolean;
}

/** 合成第二 Runtime：每个 launch 一个内存域，取消与退出都留可对账事实。 */
export class SyntheticSecondaryRuntime implements RuntimeAdapter {
  readonly id = 'synthetic-secondary-runtime';
  readonly version = '1.0.0';
  readonly proofKind: 'runtime-process' = 'runtime-process';
  private readonly domains = new Map<string, SimulatedDomain>();
  private sequence = 0;

  async start(spec: AdapterLaunchSpec): Promise<{ launchId: string }> {
    this.sequence += 1;
    const launchId = `synth-launch-${this.sequence}`;
    this.domains.set(launchId, {
      runId: spec.runId,
      launchEpoch: spec.launchEpoch,
      events: [
        this.event('started', spec.runId, spec.launchEpoch),
        this.event('progress', spec.runId, spec.launchEpoch, { phase: 'boot' }),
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
    // 只回放已产生的事件；域内不裁定终态。
    for (const event of [...domain.events]) yield event;
  }

  async cancel(launchId: string, reason: string): Promise<void> {
    const domain = this.domains.get(launchId);
    if (!domain) return;
    domain.cancelled = true;
    // 取消是事实，不是终态；终态仍由 Control 依据退出证明裁定。
    domain.events.push(this.event('progress', domain.runId, domain.launchEpoch, { cancelled: true, reason }));
  }

  async reconcile(launchId: string): Promise<{ alive: boolean; unproven: string[] }> {
    const domain = this.domains.get(launchId);
    if (!domain) return { alive: false, unproven: ['DOMAIN_UNKNOWN'] };
    if (!domain.closed) return { alive: true, unproven: [] };
    // 关闭即证明进程域已退出；checkpoint 未清则正文残留属 unproven。
    return { alive: false, unproven: domain.checkpointCleared ? [] : ['CHECKPOINT_RESIDUAL'] };
  }

  async close(launchId: string): Promise<AdapterExitProof> {
    const domain = this.domains.get(launchId);
    // 未知 launch 不得假报退出。
    if (!domain) return { outcome: 'UNKNOWN', proofKind: 'none' };
    domain.closed = true;
    domain.events.push(this.event('exited', domain.runId, domain.launchEpoch, {
      exitCode: domain.cancelled ? 1 : 0,
    }));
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

  private event(kind: AdapterEventKind, runId: string, launchEpoch: number, detail?: Record<string, unknown>): AdapterEvent {
    // 合同自检：构造期就不允许终态类或未知事件类型进入台账。
    if (!(ADAPTER_EVENT_KINDS as readonly string[]).includes(kind)) {
      throw new Error(`ADAPTER_EVENT_UNKNOWN_KIND:${kind}`);
    }
    return {
      kind,
      runId,
      launchEpoch,
      at: new Date().toISOString(),
      ...(detail !== undefined ? { detail } : {}),
    };
  }
}