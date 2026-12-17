/** 默认发布指针（REL-02）：应用 ACTIVE 且门禁通过后，在组织发布策略已批准的受众范围内自动置
 *  默认发布指针（A2 自动化档）；范围外保持人工设置（A1），不自动改指针；失败要给出未通过门禁
 *  清单供告警记录。本模块只做判定与指针写入，不跑门禁、不读时钟（promotedAt 由调用方给）、
 *  不判定放行档位（那是 delivery/release-admission 的事）。ENG-08 升级门禁由调用方提供证据，
 *  本模块只按同一判定函数决定是否放行；拒绝时的审计由带审计的入口写出。 */
import { createHash } from 'node:crypto';
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import { classifySignoffTickets, type SignoffProblem, type SignoffTicket } from './signoff-classification.js';
import {
  decideUpgradeGate,
  UPGRADE_GATE_BLOCKED_CODE,
  type RegressionRunRecord,
  type RollbackDrillRecord,
  type UpgradeGateFailure,
} from './upgrade-gate.js';

/** 一条门禁结论：门禁标识与是否通过。detail 只作告警摘要，不参与判定。 */
export interface GateResult {
  gateId: string;
  ok: boolean;
  detail?: string;
}

/** ENG-08 升级门禁证据：目标版本、其发布摘要、两类记录与判定时刻。 */
export interface UpgradeGateEvidence {
  appId: string;
  fromVersion: string;
  toVersion: string;
  /** 目标版本登记时的 releaseDigest；回归记录必须与之相同。 */
  releaseDigest: string;
  regressionRuns: readonly RegressionRunRecord[];
  rollbackDrills: readonly RollbackDrillRecord[];
  /** 判定时刻（ISO 时间）；本模块不读系统时钟。 */
  now: string;
}

/** 置指针的入参：门禁结论、目标 release、当前指针（用于判断是否已经指向该 release）、
 *  发布范围与「是否在已批准受众范围内」（缺省 true，范围外按 A1 保持人工）。 */
export interface PromoteDefaultPointerInput {
  gateResults: readonly GateResult[];
  releaseId: string;
  /** 当前默认指针指向的 release；没有指针时给 null。 */
  currentPointer: string | null;
  /** 发布范围标识（组织/受众）；缺省用 'default'。 */
  scopeId?: string;
  /** 组织发布策略是否已批准该受众范围；缺省 true（开发环境 A2 的常态）。 */
  scopeApproved?: boolean;
  /** 置指针时刻；调用方给，本模块不读系统时钟。 */
  promotedAt?: string;
  /** 逐票签核声明（ENG-07）；提供时先做分类校验，有 problem 即拒绝置指针。 */
  signoffTickets?: readonly SignoffTicket[];
  /** ENG-08 升级回归门禁证据；提供时先判定，被拒即不改指针（纯判定，不写库）。 */
  upgradeGate?: UpgradeGateEvidence;
}

/** 一次置指针的结论：promoted 表示指针已被自动改写；未改写时 refusedGates 列出未过门禁，
 *  mode 说明走的是 A2 自动还是 A1 人工。 */
export interface PromoteDefaultPointerOutcome {
  promoted: boolean;
  releaseId: string;
  /** 未通过的门禁标识清单；全过时为空数组。 */
  refusedGates: string[];
  /** 实际采用的档位：A2 自动置指针，A1 保持人工。 */
  mode: 'A2' | 'A1';
  /** 未置指针的原因码；promoted=true 时不存在。 */
  refusal?: string;
  /** 逐票签核分类问题；只在因分类问题拒绝时存在。 */
  signoffProblems?: SignoffProblem[];
  /** ENG-08 升级门禁失败清单；只在因升级门禁拒绝时存在。 */
  upgradeGateFailures?: UpgradeGateFailure[];
  /** 置指针后落库的行；未置指针时不存在。 */
  pointer?: { scopeId: string; releaseId: string; promotedAt: string; gateDigest: string };
}

/** 门禁结论的规范摘要：按 gateId 排序后逐条拼「gateId:ok」，取 sha256。空门禁集摘要非空，
 *  但空集本身按「无门禁证据」拒绝，见 promoteDefaultPointer。 */
export function gateDigestOf(gateResults: readonly GateResult[]): string {
  const lines = [...gateResults]
    .sort((left, right) => (left.gateId < right.gateId ? -1 : left.gateId > right.gateId ? 1 : 0))
    .map((gate) => `${gate.gateId}:${gate.ok ? '1' : '0'}`);
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** 判定是否可自动置指针：范围外（A1）不自动；签核分类有问题、升级门禁未过、门禁为空或任一门禁
 *  未过都拒绝并给出原因。全部条件满足才返回 promoted=true。纯函数，不写库。 */
export function promoteDefaultPointer(input: PromoteDefaultPointerInput): PromoteDefaultPointerOutcome {
  const scopeId = input.scopeId ?? 'default';
  const refusedGates = input.gateResults.filter((gate) => !gate.ok).map((gate) => gate.gateId);
  const signoffProblems =
    input.signoffTickets === undefined ? [] : classifySignoffTickets(input.signoffTickets).problems;
  const upgradeGateDecision = input.upgradeGate === undefined
    ? null
    : decideUpgradeGate({
        appId: input.upgradeGate.appId,
        fromVersion: input.upgradeGate.fromVersion,
        toVersion: input.upgradeGate.toVersion,
        releaseDigest: input.upgradeGate.releaseDigest,
        regression: { runs: input.upgradeGate.regressionRuns },
        rollbackDrill: { records: input.upgradeGate.rollbackDrills },
        now: input.upgradeGate.now,
      });
  const base = { releaseId: input.releaseId, refusedGates } as const;
  if (input.scopeApproved === false) {
    return { ...base, promoted: false, mode: 'A1', refusal: 'RELEASE_POINTER_SCOPE_NOT_APPROVED' };
  }
  if (signoffProblems.length > 0) {
    return {
      ...base,
      promoted: false,
      mode: 'A2',
      refusal: 'RELEASE_POINTER_SIGNOFF_CLASSIFICATION_INVALID',
      signoffProblems,
    };
  }
  if (upgradeGateDecision !== null && !upgradeGateDecision.passed) {
    return {
      ...base,
      promoted: false,
      mode: 'A2',
      refusal: UPGRADE_GATE_BLOCKED_CODE,
      upgradeGateFailures: upgradeGateDecision.failures,
    };
  }
  if (input.gateResults.length === 0) {
    return { ...base, promoted: false, mode: 'A2', refusal: 'RELEASE_POINTER_GATES_MISSING' };
  }
  if (refusedGates.length > 0) {
    return { ...base, promoted: false, mode: 'A2', refusal: 'RELEASE_POINTER_GATES_FAILED' };
  }
  if (input.currentPointer === input.releaseId) {
    return { ...base, promoted: false, mode: 'A2', refusal: 'RELEASE_POINTER_ALREADY_CURRENT' };
  }
  return {
    ...base,
    promoted: true,
    mode: 'A2',
    pointer: {
      scopeId,
      releaseId: input.releaseId,
      promotedAt: input.promotedAt ?? '',
      gateDigest: gateDigestOf(input.gateResults),
    },
  };
}

/** ENG-08 带审计的置指针入口：先按升级门禁证据判定（缺回归或缺 30 天内的回退演练即拒），
 *  再走 promoteDefaultPointer；被升级门禁拒绝时写一条审计，指针一行不改。audit 由启动层注入，
 *  未注入时只判定不审计。 */
export function promoteDefaultPointerWithUpgradeGate(
  input: PromoteDefaultPointerInput & { upgradeGate: UpgradeGateEvidence },
  audit?: (action: string, target: string, details: Record<string, unknown>) => void,
): PromoteDefaultPointerOutcome {
  const outcome = promoteDefaultPointer(input);
  if (outcome.refusal === UPGRADE_GATE_BLOCKED_CODE) {
    audit?.('APP_DEFAULT_POINTER_UPGRADE_GATE_BLOCKED', input.releaseId, {
      appId: input.upgradeGate.appId,
      fromVersion: input.upgradeGate.fromVersion,
      toVersion: input.upgradeGate.toVersion,
      releaseDigest: input.upgradeGate.releaseDigest,
      failures: outcome.upgradeGateFailures ?? [],
    });
  }
  return outcome;
}

/** 把置指针结论落库：只有 promoted=true 才写；已存在同 scope 的行按覆盖写（回滚/换指针都走这里）。
 *  调用方自带事务。副作用：可能写一行。 */
export function applyDefaultPointer(db: PgConnection, outcome: PromoteDefaultPointerOutcome): void {
  if (!outcome.promoted || outcome.pointer === undefined) {
    throw new PlatformError('RELEASE_POINTER_NOT_PROMOTED', outcome.refusal ?? '未置默认指针，拒绝写入');
  }
  const pointer = outcome.pointer;
  db.prepare(
    `INSERT INTO release_default_pointer(scope_id, release_id, promoted_at, gate_digest) VALUES (?, ?, ?, ?)
     ON CONFLICT(scope_id) DO UPDATE SET release_id=excluded.release_id, promoted_at=excluded.promoted_at, gate_digest=excluded.gate_digest`,
  ).run(pointer.scopeId, pointer.releaseId, pointer.promotedAt, pointer.gateDigest);
}

/** 读某个发布范围当前的默认指针；没有时返回 null。 */
export function readDefaultPointer(db: PgConnection, scopeId: string): { scopeId: string; releaseId: string; promotedAt: string; gateDigest: string } | null {
  const row = db
    .prepare('SELECT scope_id, release_id, promoted_at, gate_digest FROM release_default_pointer WHERE scope_id = ?')
    .get(scopeId) as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  return {
    scopeId: String(row.scope_id),
    releaseId: String(row.release_id),
    promotedAt: String(row.promoted_at),
    gateDigest: String(row.gate_digest),
  };
}
