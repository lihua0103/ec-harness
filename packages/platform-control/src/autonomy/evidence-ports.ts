/** 控制面存储读口与 Run 台账 → UNKNOWN 对账内核所需的证据端口与动作端口。
 *  只做委托与判据翻译，不含判定；判定完全以内核为准，不重复实现判据。 */
import { createHash } from 'node:crypto';
import type { InputCommit, PlatformStore } from '../store.js';
import type { RunRepository } from '../runs.js';
import type {
  AutomaticReconcileVerdict,
  ReconcileActionPorts,
  ReconcileEvidencePorts,
  UnknownRunForReconcile,
} from './unknown-reconcile.js';
import { assertReconcilable, type ReconcileGap } from '@ec-clinical/platform-runtime';

/** 退出证据摘要的 schema 标记；只有带这个标记的 evidence_ref 才参与事件计数比对。 */
export const EXIT_EVIDENCE_SUMMARY_SCHEMA = 'dsh.exit-evidence-summary/1';

/** 有明确「未消费」结论的输入状态；出现 UNKNOWN 一律按事实未知处理。 */
const NOT_CONSUMED_STATES: readonly InputCommit['state'][] = ['PENDING', 'NOT_SENT', 'DEFERRED'];

/** 能解析成对象且 schema 相等就返回解析对象，否则 undefined。 */
export function exitEvidenceSummaryOf(evidenceRef: string | null | undefined): Record<string, unknown> | undefined {
  if (typeof evidenceRef !== 'string' || evidenceRef.length === 0) return undefined;
  try {
    const value = JSON.parse(evidenceRef);
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      (value as { schema?: unknown }).schema === EXIT_EVIDENCE_SUMMARY_SCHEMA
    ) {
      return value as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export interface EvidencePortsDeps {
  store: Pick<PlatformStore, 'launchExitEvidenceGet' | 'attemptExitProven' | 'runEvents' | 'artifacts' | 'spawnPermitsOpen'>;
  /** 本 Run 的输入提交全量（runs.allInputs），不分页。 */
  allInputs(runId: string): InputCommit[];
  /** 本 Run 当前 launch 归属；没有 launch 时为 undefined。 */
  launchIdOf(runId: string): string | undefined;
}

/** 输入提交读口的全量视图：store.inputs 一次只给一页，本函数从 offset 0 起按页循环，直到累计
 *  条数达到该页报告的 total 或读到空页为止，返回按 sequence 顺序的全量。
 *  契约：limit 恒为 pageSize（默认 100，小于 1 时按 1 处理）；不修改 store；读口抛错原样带出。 */
export function readAllInputs(
  store: Pick<PlatformStore, 'inputs'>,
  runId: string,
  pageSize = 100,
): InputCommit[] {
  const limit = Math.max(1, Math.trunc(pageSize));
  const items: InputCommit[] = [];
  for (;;) {
    const page = store.inputs(runId, items.length, limit);
    items.push(...page.items);
    if (page.items.length === 0 || items.length >= page.total) return items;
  }
}

/** 取一项证据：读口抛错或返回 undefined 都按 null（未知）处理，不把异常带出去影响其余证据。 */
function readEvidence<T>(read: () => T | null | undefined): T | null {
  try {
    const value = read();
    return value === undefined ? null : value;
  } catch {
    return null;
  }
}

/** 退出证据：没有记录 → null（缺失）；有记录 → 内核形状，未采集引用给空串。 */
function exitEvidenceOf(deps: EvidencePortsDeps, launchId: string): ReturnType<ReconcileEvidencePorts['exitEvidence']> {
  const record = readEvidence(() => deps.store.launchExitEvidenceGet(launchId));
  if (!record) return null;
  return {
    kind: 'process-tree' as const,
    reference: record.evidenceRef ?? '',
    observedAt: record.observedAt,
  };
}

/** 进程树：attempt 的 exit_proven 三态（1 / 0 / 空）原样交给内核，缺失即未知。 */
function processTreeExitedOf(deps: EvidencePortsDeps, launchId: string): boolean | null {
  return readEvidence(() => deps.store.attemptExitProven(launchId));
}

/** 事件已持久化：退出证据摘要的 activitiesCount 与 run_events 行数相等即视为已落库；
 *  摘要缺失、不可解析或 activitiesCount 不是非负整数 → null，计数不等 → false。 */
function eventsPersistedOf(deps: EvidencePortsDeps, runId: string): boolean | null {
  const launchId = deps.launchIdOf(runId);
  if (launchId === undefined) return null;
  const record = readEvidence(() => deps.store.launchExitEvidenceGet(launchId));
  const summary = exitEvidenceSummaryOf(record?.evidenceRef);
  if (!summary) return null;
  const activitiesCount = summary.activitiesCount;
  if (typeof activitiesCount !== 'number' || !Number.isInteger(activitiesCount) || activitiesCount < 0) return null;
  const total = readEvidence(() => deps.store.runEvents(runId, 0, 1).total);
  if (total === null) return null;
  return total === activitiesCount;
}

/** 工件清单：无工件 → null（不可复算）；有工件 → 内核清单形状。
 *  digest 取按字符串排序后的 `<name>:<digest>` 行拼接再 sha256，与存储顺序无关。 */
function artifactManifestOf(deps: EvidencePortsDeps, runId: string): ReturnType<ReconcileEvidencePorts['artifactManifest']> {
  const artifacts = readEvidence(() => deps.store.artifacts(runId));
  if (!artifacts || artifacts.length === 0) return null;
  const lines = artifacts.map((artifact) => `${artifact.name}:${artifact.digest}`).sort();
  return {
    recomputable: true,
    artifactCount: artifacts.length,
    digest: createHash('sha256').update(lines.join('\n')).digest('hex'),
  };
}

/** 输入已消费：没有输入 → null（没有可判的事实）；全 CONSUMED → true；
 *  出现 PENDING / NOT_SENT / DEFERRED 即 false；出现 UNKNOWN → null。 */
function inputsConsumedOf(deps: EvidencePortsDeps, runId: string): boolean | null {
  const inputs = readEvidence(() => deps.allInputs(runId));
  if (!inputs || inputs.length === 0) return null;
  if (inputs.some((input) => input.state === 'UNKNOWN')) return null;
  if (inputs.every((input) => input.state === 'CONSUMED')) return true;
  return inputs.some((input) => NOT_CONSUMED_STATES.includes(input.state)) ? false : null;
}

/** 子任务已结清：摘要缺失 → null；descendantsDone 为 false → false；为 true 时只要还有
 *  别的 Run 的未结许可（GRANTED / CONSUMED）就无法确认 → null，否则 true。 */
function subtasksSettledOf(deps: EvidencePortsDeps, runId: string): boolean | null {
  const launchId = deps.launchIdOf(runId);
  const record = launchId === undefined ? null : readEvidence(() => deps.store.launchExitEvidenceGet(launchId));
  const summary = exitEvidenceSummaryOf(record?.evidenceRef);
  if (!summary) return null;
  if (summary.descendantsDone === false) return false;
  if (summary.descendantsDone !== true) return null;
  const permits = readEvidence(() => deps.store.spawnPermitsOpen());
  if (!permits) return null;
  return permits.some((permit) => permit.runId !== runId) ? null : true;
}

/** 证据端口装配：六个判据各交给一个小函数，本函数不含判据本身。 */
export function createReconcileEvidencePorts(deps: EvidencePortsDeps): ReconcileEvidencePorts {
  return {
    exitEvidence: (launchId) => exitEvidenceOf(deps, launchId),
    processTreeExited: (launchId) => processTreeExitedOf(deps, launchId),
    eventsPersisted: (runId) => eventsPersistedOf(deps, runId),
    artifactManifest: (runId) => artifactManifestOf(deps, runId),
    inputsConsumed: (runId) => inputsConsumedOf(deps, runId),
    subtasksSettled: (runId) => subtasksSettledOf(deps, runId),
  };
}

export interface ReconcileActionDeps {
  runs: Pick<RunRepository, 'get'>;
  /** 控制面唯一的 UNKNOWN 合法出口：只记已对账时间，不改写 UNKNOWN 结局。 */
  markReconciled(runId: string, at: string): void;
  audit(event: unknown): void;
  /** 取当前时间；缺省用系统时钟。整个模块只经由这里取当前时间。 */
  now?(): string;
}

/** 当前时间的唯一入口：deps 给了 now 就用它，否则取系统时钟并转 ISO 字符串。 */
function nowOf(deps: Pick<ReconcileActionDeps, 'now'>): string {
  return deps.now === undefined ? new Date().toISOString() : deps.now();
}

/** 动作端口装配：结清尝试、记缺口与审计都只转发注入的实现，不新增任何重派入口。 */
export function createReconcileActionPorts(deps: ReconcileActionDeps): ReconcileActionPorts {
  return {
    // UNKNOWN 是终态，台账 apply 任何事件都会被 RUN_TERMINAL 拒掉；唯一合法出口是记已对账，
    // 结局保持 UNKNOWN 作为历史事实。只有记已对账成功才写已结清审计；迁移被拒时返回 REFUSED。
    settle(run: UnknownRunForReconcile, verdict: AutomaticReconcileVerdict) {
      const current = deps.runs.get(run.runId);
      assertReconcilable(current.snapshot.state);
      try {
        deps.markReconciled(run.runId, nowOf(deps));
      } catch {
        return 'REFUSED' as const;
      }
      deps.audit({
        type: 'RUN_RECONCILED',
        runId: run.runId,
        launchId: run.launchId,
        settle: verdict.settle,
        automatic: verdict.automatic,
        auditCode: verdict.auditCode,
        missing: verdict.missing,
        redispatch: verdict.redispatch,
        since: run.since,
      });
      return 'SETTLED' as const;
    },
    // 缺口原样交给审计，事件形状与审计码以内核判定为准；refusal 是结清被拒的原因码。
    // 一次对账只会调到这里一次，因此 RUN_RECONCILE_UNKNOWN 每次对账只写一条。
    noteGaps(run: UnknownRunForReconcile, gaps: readonly ReconcileGap[], refusal?: string) {
      deps.audit({
        type: 'RUN_RECONCILE_UNKNOWN',
        runId: run.runId,
        launchId: run.launchId,
        settle: 'UNKNOWN',
        automatic: false,
        missing: gaps,
        redispatch: 'none',
        since: run.since,
        ...(refusal === undefined ? {} : { refusal }),
      });
    },
    // 读当前快照的 revision；Run 不存在或读口抛错时给 null，由调用方按过期处理。
    currentRevision(runId: string): number | null {
      try {
        return deps.runs.get(runId).snapshot.revision;
      } catch {
        return null;
      }
    },
    // 审计事件委托注入的收口。
    audit(event: unknown) {
      deps.audit(event);
    },
  };
}
