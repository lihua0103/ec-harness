/** H06-01：Runtime 适配统一合同（§11 / 计划 Phase 6 前置件）。
 *
 *  本文件只定义**合同**与合同校验，不实现任何具体 Runtime：
 *  - 计划明确「统一接口 G1、每适配器 ADR 门」，ADR 未签前不得接第二 Runtime；
 *  - 合同冻结 start / emit / cancel / reconcile / close / checkpoint 六个动作与失败语义；
 *  - 校验器保证适配器实现不越界（不改 Control 状态机、不私发终态、不持有知识写权）。
 *
 *  归属：公共控制接口由 P 集中；适配器维护者独占各自目录，不私改主状态机。 */

/** 适配器可上报的事件类型：只含运行观察事实，不含终态裁定。 */
export const ADAPTER_EVENT_KINDS = [
  'started',
  'progress',
  'interaction-requested',
  'interaction-answered',
  'artifact-produced',
  'checkpoint-written',
  'exited',
] as const;
export type AdapterEventKind = (typeof ADAPTER_EVENT_KINDS)[number];

/** 终态裁定只归 Control：适配器即使上报也不得自行决定 Run 结局。 */
export const ADAPTER_FORBIDDEN_EVENT_KINDS = ['succeeded', 'failed', 'cancelled', 'recovered', 'retried'] as const;

export interface AdapterLaunchSpec {
  runId: string;
  launchEpoch: number;
  /** 授权输入挂载点（只读）；适配器不得读取列表外路径。 */
  inputMounts: readonly string[];
  /** 可写输出目录（临时产物）；完成后由 Control 封存。 */
  outputDir: string;
  /** 允许的网络目的地（获批模型/工具）；空数组 = 无网络。 */
  allowedNetwork: readonly string[];
  /** 取消令牌文件路径（与 execution-domain 的 control 文件同一语义）。 */
  cancelSignalPath: string;
}

export interface AdapterEvent {
  kind: AdapterEventKind;
  runId: string;
  launchEpoch: number;
  at: string;
  /** 事件摘要，不含业务正文。 */
  digest?: string;
  detail?: Record<string, unknown>;
}

export interface AdapterExitProof {
  outcome: 'EXITED' | 'CANCELLED' | 'UNKNOWN';
  /** 进程树/OS 域退出证明；缺失即 UNKNOWN，不得假报完成。 */
  proofKind: 'runtime-process' | 'os-domain' | 'none';
  exitCode?: number;
  evidenceDigest?: string;
}

/** 适配器合同：实现方必须全部提供；Control 只用这六个动作驱动。 */
export interface RuntimeAdapter {
  /** 适配器标识与版本（纳入运行时摘要）。 */
  readonly id: string;
  readonly version: string;
  /** 声明支持的 OS 域证明类型；'none' 表示不满足受管执行要求。 */
  readonly proofKind: AdapterExitProof['proofKind'];
  start(spec: AdapterLaunchSpec): Promise<{ launchId: string }>;
  /** 事件流：只允许 ADAPTER_EVENT_KINDS；出现终态类事件视为越界。 */
  emit(launchId: string): AsyncIterable<AdapterEvent>;
  cancel(launchId: string, reason: string): Promise<void>;
  /** 对账：核对实际进程/外部副作用；无法证实 → UNKNOWN。 */
  reconcile(launchId: string): Promise<{ alive: boolean; unproven: string[] }>;
  close(launchId: string): Promise<AdapterExitProof>;
  /** checkpoint 清理证明：必须证明正文/缓存/日志中无业务内容残留。 */
  checkpoint(launchId: string): Promise<{ cleared: boolean; residual: string[] }>;
}

export interface AdapterContractViolation {
  adapterId: string;
  reason: string;
}

/** 合同校验：结构完整性 + 越界声明。返回全部违规（不抛错，便于一次报告）。 */
export function validateRuntimeAdapter(adapter: Partial<RuntimeAdapter> | undefined): AdapterContractViolation[] {
  const violations: AdapterContractViolation[] = [];
  if (!adapter || typeof adapter !== 'object') return [{ adapterId: 'unknown', reason: 'ADAPTER_MISSING' }];
  const adapterId = typeof adapter.id === 'string' && adapter.id.trim() ? adapter.id : 'unknown';
  for (const key of ['id', 'version'] as const) {
    if (typeof adapter[key] !== 'string' || !String(adapter[key]).trim()) {
      violations.push({ adapterId, reason: `ADAPTER_FIELD_MISSING:${key}` });
    }
  }
  for (const key of ['start', 'emit', 'cancel', 'reconcile', 'close', 'checkpoint'] as const) {
    if (typeof adapter[key] !== 'function') violations.push({ adapterId, reason: `ADAPTER_ACTION_MISSING:${key}` });
  }
  // 证明等级：'none' 不满足受管执行要求，必须在接入前声明为不满足。
  if (adapter.proofKind !== 'runtime-process' && adapter.proofKind !== 'os-domain' && adapter.proofKind !== 'none') {
    violations.push({ adapterId, reason: 'ADAPTER_PROOF_KIND_INVALID' });
  }
  return violations;
}

/** 事件越界校验：适配器不得裁定终态，也不得发明事件类型。 */
export function validateAdapterEvent(event: { kind?: unknown; runId?: unknown; launchEpoch?: unknown }): string | undefined {
  if (!event || typeof event !== 'object') return 'ADAPTER_EVENT_INVALID';
  if ((ADAPTER_FORBIDDEN_EVENT_KINDS as readonly string[]).includes(String(event.kind))) return 'ADAPTER_EVENT_TERMINAL_FORBIDDEN';
  if (!(ADAPTER_EVENT_KINDS as readonly string[]).includes(String(event.kind))) return 'ADAPTER_EVENT_UNKNOWN_KIND';
  if (typeof event.runId !== 'string' || !event.runId.trim()) return 'ADAPTER_EVENT_RUN_MISSING';
  if (!Number.isSafeInteger(event.launchEpoch) || (event.launchEpoch as number) < 1) return 'ADAPTER_EVENT_EPOCH_INVALID';
  return undefined;
}

/** 退出证明是否足以让 Control 判 SUCCEEDED：缺证明或 'none' 一律不够。 */
export function exitProofSufficient(proof: AdapterExitProof | undefined, required: 'runtime-process' | 'os-domain'): boolean {
  if (!proof) return false;
  if (proof.outcome !== 'EXITED') return false;
  if (proof.proofKind === 'none') return false;
  if (required === 'os-domain' && proof.proofKind !== 'os-domain') return false;
  return true;
}