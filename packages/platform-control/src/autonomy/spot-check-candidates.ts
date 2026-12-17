/** 抽检候选来源适配器：把决策审计、已裁决决定包、自动处置审计三类事实读成内核抽检候选。
 *  只做「读行 → 候选 + 来源引用」的映射，不判比例、不写库；已采样过的来源在这里被跳过，
 *  每个来源按时间升序最多取 limit 条。口径说明：
 *  - 决策审计：未拒绝且档位为 A2/A3 的行，同意率取同 (role_id, scenario_id) 最近 100 条未拒绝占比。
 *  - 决定包：DECIDED 的包；包自身不带自主档位（流转恒 A1），文档声明了 A2/A3 时以声明为准，
 *    否则按 A2 计入抽检；落库的 level 列仍记真实路由层级 A1；审阅时长取 decision.at − createdAt。
 *    NFR-09：一次通过率高于 95% 或审阅时长低于 2 分钟的包标 forcedReason，由编排层直接入选。
 *  - 自动处置：AUTO_DISPOSITION 事件，档位取事件 level（缺失按 A3）；异常处置标 forcedReason，
 *    由编排层直接入选、不走比例。 */
import type { PgConnection } from '../pg/pg-connection.js';
import type { AutonomyLevel, SpotCandidate } from '@ec-clinical/platform-runtime';
import type { SpotCheckSourceKind } from './spot-check-store.js';
import { isAbnormalDisposition, type AutoDispositionCode } from './auto-disposition-recorder.js';

/** 候选的来源引用：落库时填 spot_checks 的来源列与归属列。 */
export interface SpotCandidateRef {
  sourceKind: SpotCheckSourceKind;
  /** 决策审计的 sequence、决定包的 packageId、自动处置的 event_id。 */
  sourceRef: string;
  runId?: string;
  workId?: string;
  action?: string;
  subject: string;
  /** 落库用的真实路由层级：决定包流转恒为 A1，与参与比例抽样的候选档位不是一回事。 */
  storedLevel?: AutonomyLevel;
  /** 非比例入选原因：异常处置与 NFR-09 阈值达标的包由编排层直接入选。 */
  forcedReason?: 'ABNORMAL_DISPOSITION' | 'HIGH_APPROVAL_RATE' | 'SHORT_REVIEW';
}

/** NFR-09 抽检自动入选阈值：一次通过率高于 95%（需求书原文，实测后可调）。 */
export const AUTO_SPOT_CHECK_APPROVED_RATE = 0.95;

/** NFR-09 抽检自动入选阈值：中位审阅时长低于 2 分钟（120000ms，需求书原文，实测后可调）。 */
export const AUTO_SPOT_CHECK_REVIEW_MILLIS = 120_000;

/** 一个来源的读取结果：候选与按 decisionId 索引的来源引用。 */
export interface SpotCandidateBatch {
  candidates: SpotCandidate[];
  refs: Map<string, SpotCandidateRef>;
}

const LEVELS: readonly AutonomyLevel[] = ['A0', 'A1', 'A2', 'A3'];

const asLevel = (value: unknown): AutonomyLevel | undefined =>
  LEVELS.find((level) => level === value);

const nullableText = (value: unknown): string | undefined =>
  value === null || value === undefined ? undefined : String(value);

/** 解析 JSON 文本；非法或非对象返回 undefined。 */
const parseRecord = (text: string): Record<string, unknown> | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  return parsed as Record<string, unknown>;
};

/** 同 (roleId, scenarioId) 最近 100 条决策审计里未拒绝的占比；两者缺一返回 undefined。 */
function approvalRateOf(db: PgConnection, roleId: string | undefined, scenarioId: string | undefined): number | undefined {
  if (roleId === undefined || scenarioId === undefined) return undefined;
  const row = db.prepare(
    'SELECT COUNT(*) AS total, SUM(CASE WHEN rejected=0 THEN 1 ELSE 0 END) AS approved FROM ('
    + ' SELECT rejected FROM decision_audit WHERE role_id=? AND scenario_id=? ORDER BY sequence DESC LIMIT 100'
    + ')',
  ).get(roleId, scenarioId) as Record<string, unknown> | undefined;
  const total = Number(row?.total ?? 0);
  if (total === 0) return undefined;
  return Number(row?.approved ?? 0) / total;
}

/** 决策审计来源：未拒绝的 A2/A3 行，按 created_at、sequence 升序，最多 limit 条。 */
export function decisionAuditCandidates(db: PgConnection, limit: number): SpotCandidateBatch {
  const rows = db.prepare(
    "SELECT a.sequence, a.run_id, a.work_id, a.action, a.scenario_id, a.role_id, a.autonomy_level, a.created_at"
    + ' FROM decision_audit a'
    + " LEFT JOIN spot_checks s ON s.source_kind='DECISION_AUDIT' AND s.source_ref=CAST(a.sequence AS TEXT)"
    + " WHERE a.rejected=0 AND a.autonomy_level IN ('A2','A3') AND s.sample_id IS NULL"
    + ' ORDER BY a.created_at, a.sequence LIMIT ?',
  ).all(limit) as Array<Record<string, unknown>>;
  const candidates: SpotCandidate[] = [];
  const refs = new Map<string, SpotCandidateRef>();
  for (const row of rows) {
    const level = asLevel(row.autonomy_level);
    if (level === undefined) continue;
    const sequence = String(row.sequence);
    const decisionId = `decision-audit:${sequence}`;
    const roleId = nullableText(row.role_id);
    const scenarioId = nullableText(row.scenario_id);
    const approvedRate = approvalRateOf(db, roleId, scenarioId);
    candidates.push({
      decisionId,
      level,
      ...(roleId !== undefined ? { roleId } : {}),
      ...(scenarioId !== undefined ? { scenarioId } : {}),
      ...(approvedRate !== undefined ? { approvedRate } : {}),
    });
    refs.set(decisionId, {
      sourceKind: 'DECISION_AUDIT',
      sourceRef: sequence,
      ...(nullableText(row.run_id) !== undefined ? { runId: String(row.run_id) } : {}),
      ...(nullableText(row.work_id) !== undefined ? { workId: String(row.work_id) } : {}),
      action: String(row.action),
      subject: String(row.action),
    });
  }
  return { candidates, refs };
}

/** 同场景最近 100 个已裁决包的同意占比：包正文 decision.outcome 为 approve 的比例；
 *  无已裁决包时返回 undefined。 */
function packageApprovalRateOf(db: PgConnection, scenarioId: string): number | undefined {
  const rows = db.prepare(
    "SELECT document FROM decision_packages WHERE scenario_id=? AND status='DECIDED'"
    + ' ORDER BY created_at DESC, package_id DESC LIMIT 100',
  ).all(scenarioId) as Array<Record<string, unknown>>;
  let total = 0;
  let approved = 0;
  for (const row of rows) {
    const document = parseRecord(String(row.document));
    const decision = document?.['decision'];
    if (typeof decision !== 'object' || decision === null || Array.isArray(decision)) continue;
    total += 1;
    if ((decision as Record<string, unknown>)['outcome'] === 'approve') approved += 1;
  }
  return total === 0 ? undefined : approved / total;
}

/** 决定包来源：DECIDED 且未采样的包，按 created_at、package_id 升序，最多 limit 条。 */
export function decisionPackageCandidates(db: PgConnection, limit: number): SpotCandidateBatch {
  const rows = db.prepare(
    'SELECT p.package_id, p.run_id, p.work_id, p.scenario_id, p.subject, p.document, p.created_at'
    + ' FROM decision_packages p'
    + " LEFT JOIN spot_checks s ON s.source_kind='DECISION_PACKAGE' AND s.source_ref=p.package_id"
    + " WHERE p.status='DECIDED' AND s.sample_id IS NULL"
    + ' ORDER BY p.created_at, p.package_id LIMIT ?',
  ).all(limit) as Array<Record<string, unknown>>;
  const candidates: SpotCandidate[] = [];
  const refs = new Map<string, SpotCandidateRef>();
  for (const row of rows) {
    const packageId = String(row.package_id);
    const document = parseRecord(String(row.document));
    const declared = asLevel(document?.['autonomyLevel']);
    const level: AutonomyLevel = declared === 'A2' || declared === 'A3' ? declared : 'A2';
    const decisionId = `package:${packageId}`;
    const scenarioId = String(row.scenario_id);
    const createdAt = String(row.created_at);
    const decisionAt = (() => {
      const decision = document?.['decision'];
      if (typeof decision !== 'object' || decision === null || Array.isArray(decision)) return undefined;
      const at = (decision as Record<string, unknown>)['at'];
      return typeof at === 'string' ? at : undefined;
    })();
    const reviewMillis = decisionAt === undefined ? undefined : Date.parse(decisionAt) - Date.parse(createdAt);
    const approvedRate = packageApprovalRateOf(db, scenarioId);
    // NFR-09：一次通过率高于 95% 或审阅时长低于 2 分钟的包自动进入抽检，不走比例。
    const autoReason: SpotCandidateRef['forcedReason'] =
      approvedRate !== undefined && approvedRate > AUTO_SPOT_CHECK_APPROVED_RATE
        ? 'HIGH_APPROVAL_RATE'
        : reviewMillis !== undefined && Number.isFinite(reviewMillis) && reviewMillis >= 0
          && reviewMillis < AUTO_SPOT_CHECK_REVIEW_MILLIS
          ? 'SHORT_REVIEW'
          : undefined;
    candidates.push({
      decisionId,
      level,
      scenarioId,
      ...(approvedRate !== undefined ? { approvedRate } : {}),
      ...(reviewMillis !== undefined && Number.isFinite(reviewMillis) ? { reviewMillis } : {}),
    });
    refs.set(decisionId, {
      sourceKind: 'DECISION_PACKAGE',
      sourceRef: packageId,
      runId: String(row.run_id),
      ...(nullableText(row.work_id) !== undefined ? { workId: String(row.work_id) } : {}),
      subject: String(row.subject),
      // 包流转恒走 A1；level 列记真实路由层级，抽检档位只用于比例与筛选。
      storedLevel: 'A1',
      ...(autoReason !== undefined ? { forcedReason: autoReason } : {}),
    });
  }
  return { candidates, refs };
}

/** 自动处置来源：AUTO_DISPOSITION 且未采样的事件，按 at、sequence 升序，最多 limit 条；
 *  异常处置标 forcedReason='ABNORMAL_DISPOSITION'，由编排层直接入选。 */
export function autoDispositionCandidates(db: PgConnection, limit: number): SpotCandidateBatch {
  const rows = db.prepare(
    'SELECT e.sequence, e.event_id, e.action, e.autonomy_level, e.at, e.document'
    + ' FROM autonomy_audit_events e'
    + " LEFT JOIN spot_checks s ON s.source_kind='AUTO_DISPOSITION' AND s.source_ref=e.event_id"
    + " WHERE e.event_type='AUTO_DISPOSITION' AND s.sample_id IS NULL"
    + ' ORDER BY e.at, e.sequence LIMIT ?',
  ).all(limit) as Array<Record<string, unknown>>;
  const candidates: SpotCandidate[] = [];
  const refs = new Map<string, SpotCandidateRef>();
  for (const row of rows) {
    const eventId = String(row.event_id);
    const code = String(row.action ?? '');
    const level = asLevel(row.autonomy_level) ?? 'A3';
    const decisionId = `auto-disposition:${eventId}`;
    const document = parseRecord(String(row.document));
    const object = document?.['object'];
    const objectKind = typeof object === 'object' && object !== null && !Array.isArray(object)
      ? nullableText((object as Record<string, unknown>)['kind'])
      : undefined;
    const objectId = typeof object === 'object' && object !== null && !Array.isArray(object)
      ? nullableText((object as Record<string, unknown>)['id'])
      : undefined;
    candidates.push({ decisionId, level });
    refs.set(decisionId, {
      sourceKind: 'AUTO_DISPOSITION',
      sourceRef: eventId,
      action: code,
      subject: objectKind !== undefined && objectId !== undefined ? `${objectKind}:${objectId}` : code,
      ...(isAbnormalDisposition(code as AutoDispositionCode) ? { forcedReason: 'ABNORMAL_DISPOSITION' as const } : {}),
    });
  }
  return { candidates, refs };
}
