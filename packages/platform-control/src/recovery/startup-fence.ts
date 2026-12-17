/** 启动装栅栏（R10）：控制面启动时比对库内已装代次（recovery_fence 单行）与库外权威代次
 *  （旁车 recovery-epoch 日志），需要时装一次栅栏，并把被超代的在途 Run 记成 UNKNOWN
 *  （原因 RECOVERY_EPOCH_SUPERSEDED）。代次比对、作废旧代次外发物与栅栏落库全在 epoch-fence.ts，
 *  旁车读取在 recovery-epoch.ts；本文件只做「读两处代次 → 决定是否装 → 经端口处置在途 Run → 审计」，
 *  不直接碰 runs 表、不重派、不改旁车、不改栅栏相位。bootstrap.ts 的调用点不在本文件，
 *  入口是 ensureStartupFence。 */
import { existsSync } from 'node:fs';
import type { PgConnection } from '../pg/pg-connection.js';
import type { RunState } from '@ec-clinical/platform-runtime';
import {
  installRecoveryFence,
  planFenceTransition,
  readRecoveryFence,
  type FenceInstallReport,
  type FenceTransitionKind,
} from './epoch-fence.js';
import { readRecoveryEpoch, recoveryEpochPath } from './recovery-epoch.js';

/** 被超代在途 Run 记 UNKNOWN 的固定原因码；内核作废旧外发物时用同一个串。 */
export const RECOVERY_EPOCH_SUPERSEDED = 'RECOVERY_EPOCH_SUPERSEDED';

/** 每把一个在途 Run 记成 UNKNOWN 成功，就写一条这个动作的审计。 */
export const SUPERSEDED_RUN_AUDIT_ACTION = 'RECOVERY_EPOCH_SUPERSEDED_RUN';

/** 端口拒绝迁移（返回 false）时记入 runsSkipped 的固定原因码。 */
export const RUN_UNKNOWN_REFUSED = 'RUN_UNKNOWN_REFUSED';

/** 端口抛错且带不出错误码时记入 runsSkipped 的固定原因码。 */
export const RUN_UNKNOWN_FAILED = 'RUN_UNKNOWN_FAILED';

/** 被超代清单里的 Run 已不在在途集合（已被别的路径结清）时记入 runsSkipped 的固定原因码。 */
export const RUN_NOT_IN_FLIGHT = 'RUN_NOT_IN_FLIGHT';

/** 权威代次读不出（旁车不存在、空日志或链校验失败）时报告里的说明码。 */
export const AUTHORITY_EPOCH_ABSENT = 'AUTHORITY_EPOCH_ABSENT';

/** 在途 Run 的最小读取形状：runId 定位；state 只作审计证据；revision 是写 UNKNOWN 时做 CAS 的
 *  快照修订号（与 service.ts 的 runs.apply 第三个入参同源）。 */
export interface StartupFenceRun {
  runId: string;
  state: RunState;
  revision: number;
}

/** 处置在途 Run 的动作端口：由调用方接控制面服务，本文件不直接读写 runs 表。
 *  三个端口都在栅栏装完之后才被调用；端口抛错不会中断其余 Run 的处置。 */
export interface StartupFencePorts {
  /** 读当前在途 Run（STARTING/RUNNING 等未落终态的运行）。只在安装报告没有给出被超代清单时
   *  被调用一次，返回值按 runId 索引后与报告清单求交。 */
  inFlightRuns(): StartupFenceRun[];
  /** 把 Run 记成 UNKNOWN：reason 恒为 RECOVERY_EPOCH_SUPERSEDED，expectedRevision 是快照修订号。
   *  返回 true 表示迁移已落库；返回 false 表示迁移被拒（修订过期或状态已变），调用方记入
   *  runsSkipped 且不抛。实现方自行决定是否同时清许可/更新 launch（service.ts 的既有做法）。 */
  markRunUnknown(input: { runId: string; expectedRevision: number; reason: string; actor: string }): boolean;
  /** 审计端口：签名与控制面 store.audit 一致。每记成功一个 Run 调一次。 */
  audit(actor: string, action: string, target: string, details: unknown): void;
}

/** ensureStartupFence 的入参：storePath 用来定位旁车（`<storePath>.recovery-epoch`）；
 *  actor/now 原样传给内核安装栅栏；reason 可选，只作栅栏单行的说明。 */
export interface StartupFenceInput {
  storePath: string;
  actor: string;
  now: string;
  reason?: string;
}

/** 一次启动装栅栏的结局：kind 为 NONE 表示没装（已最新、首次启动或权威代次读不出）；
 *  reason 只在 NONE 或跳过项上给出说明码；fromEpoch/toEpoch 是本次前后的库内已装代次
 *  （NONE 时两者相同）；installed 是内核安装报告（NONE 时为 null）。 */
export interface StartupFenceReport {
  kind: 'NONE' | FenceTransitionKind;
  reason?: string;
  fromEpoch: number;
  toEpoch: number;
  installed: FenceInstallReport | null;
  runsMarkedUnknown: string[];
  runsSkipped: Array<{ runId: string; reason: string }>;
}

/** 读旁车权威代次：文件不存在、读失败或链校验失败都返回 null（调用方按「没有权威代次」处理，
 *  不安装、不推进）。只读，不创建旁车文件。 */
export function authorityEpochOf(storePath: string): number | null {
  const path = recoveryEpochPath(storePath);
  if (!existsSync(path)) return null;
  try {
    const { epoch } = readRecoveryEpoch(storePath);
    return epoch;
  } catch {
    return null;
  }
}

/** 端口抛错时取错误码：只认对象上的 string 码（控制面 PlatformError 与 runtime RunError 同形），
 *  其余一律 RUN_UNKNOWN_FAILED。刻意不用 instanceof，跨包同名错误类不能互相判定。 */
const errorCodeOf = (error: unknown): string => {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code: unknown }).code;
    if (typeof code === 'string' && code) return code;
  }
  return RUN_UNKNOWN_FAILED;
};

/** 决定本次要不要处置在途 Run：安装报告给了被超代清单（非空）就以它为准，按报告顺序去重；
 *  否则取端口给的全部在途 Run。清单里的 Run 已不在在途集合时记入 skipped。 */
const candidateRuns = (
  installed: FenceInstallReport,
  inFlight: StartupFenceRun[],
): { runs: StartupFenceRun[]; missing: string[] } => {
  if (installed.supersededRunIds.length === 0) return { runs: inFlight, missing: [] };
  const byId = new Map(inFlight.map((run) => [run.runId, run]));
  const runs: StartupFenceRun[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const runId of installed.supersededRunIds) {
    if (seen.has(runId)) continue;
    seen.add(runId);
    const run = byId.get(runId);
    if (run) runs.push(run);
    else missing.push(runId);
  }
  return { runs, missing };
};

/** 启动装栅栏：先读库内栅栏单行与旁车权威代次，再按三种情形处置——
 *  1. 权威代次读不出（旁车不存在/空/链坏）→ NONE，不装（首次启动与「栅栏在、旁车丢」都走这里，
 *     后者由已装栅栏继续放行本代次，不拿猜测的代次重装）；
 *  2. 已有栅栏行、已装代次等于权威代次且相位为 SERVING → NONE，不装也不动在途 Run；
 *  3. 其余情形 → 内核 planFenceTransition 比对后 installRecoveryFence（代次回退由内核抛
 *     RECOVERY_EPOCH_REGRESSED，原样透传、库里什么都没改），装完把在途 Run 逐个经端口要求记
 *     UNKNOWN（原因 RECOVERY_EPOCH_SUPERSEDED、修订号取快照修订号），每个成功记一条审计。
 *  副作用：情形 3 可能改写 outbox_messages / spawn_permits / launch_attempts 与两张栅栏表，
 *  并经端口改写 runs 表与写审计；不重派任何 Run，不改旁车。 */
export function ensureStartupFence(
  db: PgConnection,
  ports: StartupFencePorts,
  input: StartupFenceInput,
): StartupFenceReport {
  const fence = readRecoveryFence(db);
  const authorityEpoch = authorityEpochOf(input.storePath);
  const fromEpoch = fence ? fence.installedEpoch : 0;
  if (authorityEpoch === null || authorityEpoch === 0) {
    return {
      kind: 'NONE',
      reason: AUTHORITY_EPOCH_ABSENT,
      fromEpoch,
      toEpoch: fromEpoch,
      installed: null,
      runsMarkedUnknown: [],
      runsSkipped: [],
    };
  }
  if (fence && fence.installedEpoch === authorityEpoch && fence.phase === 'SERVING') {
    return {
      kind: 'NONE',
      fromEpoch,
      toEpoch: authorityEpoch,
      installed: null,
      runsMarkedUnknown: [],
      runsSkipped: [],
    };
  }
  // 先比对再装：REGRESSED 由内核在安装入口抛错，这里不吞、不改写错误码。
  const kind = planFenceTransition(fence ? fence.installedEpoch : undefined, authorityEpoch);
  const installed = installRecoveryFence(db, {
    authorityEpoch,
    actor: input.actor,
    now: input.now,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  });
  const { runs, missing } = candidateRuns(installed, ports.inFlightRuns());
  const runsMarkedUnknown: string[] = [];
  const runsSkipped: Array<{ runId: string; reason: string }> = missing.map((runId) => ({
    runId,
    reason: RUN_NOT_IN_FLIGHT,
  }));
  for (const run of runs) {
    try {
      const marked = ports.markRunUnknown({
        runId: run.runId,
        expectedRevision: run.revision,
        reason: RECOVERY_EPOCH_SUPERSEDED,
        actor: input.actor,
      });
      if (!marked) {
        runsSkipped.push({ runId: run.runId, reason: RUN_UNKNOWN_REFUSED });
        continue;
      }
    } catch (error) {
      runsSkipped.push({ runId: run.runId, reason: errorCodeOf(error) });
      continue;
    }
    runsMarkedUnknown.push(run.runId);
    ports.audit(input.actor, SUPERSEDED_RUN_AUDIT_ACTION, run.runId, {
      reason: RECOVERY_EPOCH_SUPERSEDED,
      fromEpoch: installed.fromEpoch ?? 0,
      toEpoch: installed.toEpoch,
      previousState: run.state,
      expectedRevision: run.revision,
    });
  }
  return {
    kind,
    fromEpoch,
    toEpoch: installed.toEpoch,
    installed,
    runsMarkedUnknown,
    runsSkipped,
  };
}
