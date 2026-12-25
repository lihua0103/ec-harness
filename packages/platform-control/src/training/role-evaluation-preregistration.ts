/** EL-16 预登记独立留档（CR03）：评测运行前在服务端创建并密封预登记，落
 *  role_evaluation_preregistrations 表（只增不改不删）；后续评测按 preregistrationId 取
 *  服务端留档判定，不采信客户端事后补交的预登记对象。登记时刻由服务端时钟落库，客户端自报
 *  的 now 一律忽略。
 *
 *  B5 修订：
 *  - CR01 租户/项目绑定：每条留档记录绑定受信租户（tenant_id）与项目（project_id），由鉴权路由
 *    校验主体项目权限后传入；历史缺绑定行 tenant_id/project_id 为 NULL，不得被当有效绑定放行。
 *  - CR03 幂等重放：预登记 id 含服务端时刻，直接按 id 判重在不同时刻会失效；改为按「同绑定
 *    同主体同内容（剔除服务端时刻）」识别重试，同一轮未消耗前返回原登记；已被评测轮消耗后
 *    再提交同内容是合法新轮，新建登记不合并。
 *  - CR04 时刻严格解析：所有登记/封存时刻按带时区的 ISO-8601 真实时刻解析为 epoch ms，拒绝
 *    非法或异时区字符串比较。 */
import { createHash, randomUUID } from 'node:crypto';
import { PlatformError } from '../registry.js';
import {
  createPreregistration,
  computePreregistrationDigest,
  canonicalJson,
  type PreregistrationInput,
} from './preregistration.js';
import { roleEvaluationRunListFor } from './role-evaluation-store.js';
import type { PgConnection } from '../pg/pg-connection.js';

/** 预登记绑定的受信租户/项目上下文（来自鉴权主体与项目授权，不采信请求体自报）。 */
export interface PreregistrationBinding {
  tenantId: string;
  projectId: string;
}

/** role_evaluation_preregistrations 一行的内存形态；content 是密封预登记的快照 JSON。
 *  tenantId/projectId 为 null 只可能来自旧库未绑定租户/项目的历史行（不可放行）。 */
export interface RoleEvaluationPreregistrationRecord {
  preregistrationId: string;
  digest: string;
  tenantId: string | null;
  projectId: string | null;
  /** 预登记绑定的评测集（判定时必须一致，跨集/跨角色引用即拒绝）。 */
  setId: string;
  roleId: string;
  scenarioId: string;
  /** 密封预登记快照（含 sealed=true 与 preregistrationDigest），原样存取。 */
  content: Record<string, unknown>;
  /** 服务端登记时刻；评测尝试的创建时间早于它即拒绝。 */
  registeredAt: string;
  createdBy: string;
}

const textOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

const decodeRow = (row: Record<string, unknown>): RoleEvaluationPreregistrationRecord => {
  const content = JSON.parse(String(row.content)) as Record<string, unknown>;
  return {
    preregistrationId: String(row.preregistration_id),
    digest: String(row.digest),
    // 旧库行/未补列结果可能是 undefined 或 NULL：一律按缺绑定处理（fail-closed）。
    tenantId: textOrNull(row.tenant_id),
    projectId: textOrNull(row.project_id),
    setId: String(row.set_id),
    roleId: String(row.role_id),
    scenarioId: String(row.scenario_id),
    content,
    registeredAt: String(row.registered_at),
    createdBy: String(row.created_by),
  };
};

/** 严格解析带时区 ISO-8601 时刻为 epoch ms；缺时区、非法日历/时分秒、非字符串或带空白一律返回
 *  undefined（CR04：不允许字典序字符串比较或 Date 宽松纠错把非法时间当有效）。 */
export function parseStrictInstant(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/.exec(value);
  if (match === null) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? '';
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return undefined;
  }
  // 回查日历（含闰年与月天数）：非法日期（如 02-30）经 Date 归一化后会与输入不一致，直接拒绝。
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(hour, minute, second, 0);
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day
      || probe.getUTCHours() !== hour || probe.getUTCMinutes() !== minute || probe.getUTCSeconds() !== second) {
    return undefined;
  }
  const millis = fraction === '' ? 0 : Number(fraction.slice(0, 3).padEnd(3, '0'));
  let offsetMinutes = 0;
  if (match[8] !== 'Z') {
    const offsetHour = Number(match[10]);
    const offsetMinute = Number(match[11]);
    if (offsetHour > 23 || offsetMinute > 59) return undefined;
    offsetMinutes = (match[9] === '-' ? -1 : 1) * (offsetHour * 60 + offsetMinute);
  }
  return probe.getTime() + millis - offsetMinutes * 60_000;
}

/** 插入一条预登记登记；同 id 重复由唯一约束当场拒绝，由服务层做幂等重放。副作用：插一行。 */
export function roleEvaluationPreregistrationInsert(
  db: PgConnection,
  record: RoleEvaluationPreregistrationRecord,
): void {
  db.prepare(
    `INSERT INTO role_evaluation_preregistrations(preregistration_id,digest,set_id,role_id,scenario_id,content,registered_at,created_by,tenant_id,project_id)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    record.preregistrationId, record.digest, record.setId, record.roleId, record.scenarioId,
    JSON.stringify(record.content), record.registeredAt, record.createdBy, record.tenantId, record.projectId,
  );
}

/** 按 id 读取预登记登记；不存在返回 undefined。只读。 */
export function roleEvaluationPreregistrationGetById(
  db: PgConnection,
  preregistrationId: string,
): RoleEvaluationPreregistrationRecord | undefined {
  const row = db.prepare(
    'SELECT * FROM role_evaluation_preregistrations WHERE preregistration_id=?',
  ).get(preregistrationId);
  return row ? decodeRow(row) : undefined;
}

/** 按绑定维度列出同主体历史登记（用于同内容重试识别）；只读。旧库缺绑定行不会命中。 */
function roleEvaluationPreregistrationListByBinding(
  db: PgConnection,
  binding: PreregistrationBinding & {
    setId: string; roleId: string; scenarioId: string; createdBy: string;
  },
): RoleEvaluationPreregistrationRecord[] {
  const rows = db.prepare(
    'SELECT * FROM role_evaluation_preregistrations'
    + ' WHERE set_id=? AND role_id=? AND scenario_id=? AND tenant_id=? AND project_id=? AND created_by=?',
  ).all(
    binding.setId, binding.roleId, binding.scenarioId,
    binding.tenantId, binding.projectId, binding.createdBy,
  );
  return rows.map((row) => decodeRow(row));
}

/** 对外公开视图：只有 id、摘要、绑定与登记时刻；预登记正文不回传，摘要可随时复算核对。 */
export interface PublicRoleEvaluationPreregistration {
  preregistrationId: string;
  digest: string;
  tenantId: string | null;
  projectId: string | null;
  setId: string;
  roleId: string;
  scenarioId: string;
  registeredAt: string;
  createdBy: string;
}

const publicOf = (record: RoleEvaluationPreregistrationRecord): PublicRoleEvaluationPreregistration => ({
  preregistrationId: record.preregistrationId,
  digest: record.digest,
  tenantId: record.tenantId,
  projectId: record.projectId,
  setId: record.setId,
  roleId: record.roleId,
  scenarioId: record.scenarioId,
  registeredAt: record.registeredAt,
  createdBy: record.createdBy,
});

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;

function requireToken(value: unknown, field: string): string {
  if (typeof value !== 'string' || !TOKEN.test(value)) {
    throw new PlatformError('ROLE_EVALUATION_INPUT_INVALID', `${field} 必须是合法 token`);
  }
  return value;
}

/** 预登记登记端口：register 由服务端封存并绑定租户/项目，get 只读。 */
export interface RoleEvaluationPreregistrations {
  register(
    input: Record<string, unknown>,
    actor: string,
    binding: PreregistrationBinding,
  ): PublicRoleEvaluationPreregistration;
  get(preregistrationId: string): PublicRoleEvaluationPreregistration | undefined;
}

/** 剔除服务端封存时刻与派生展示字段后的内容摘要：同内容跨时刻重试得到同一 key，供幂等重放识别。 */
const DERIVED_FIELDS = new Set(['now', 'sealed', 'preregistrationDigest', 'preregistrationId']);
function contentKeyOf(content: Record<string, unknown>): string {
  const picked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(content)) {
    if (DERIVED_FIELDS.has(key)) continue;
    picked[key] = value;
  }
  return createHash('sha256').update(canonicalJson(picked)).digest('hex');
}

/** 构造预登记登记端口：读写落在传入的库连接上；时刻一律取 now()（服务端时钟）。
 *  evaluationRunsFor 用于判定同内容重试是「重放」还是「合法新轮」（已被评测轮消耗后再次提交
 *  同内容属于新轮，不得合并回旧登记）；缺省按 role_evaluation_runs 的集合查询。 */
export function createRoleEvaluationPreregistrations(deps: {
  db: PgConnection;
  now(): string;
  evaluationRunsFor?(setId: string): readonly { readonly createdAt: string; readonly verdict: string }[];
}): RoleEvaluationPreregistrations {
  const db = deps.db;
  const runsFor = deps.evaluationRunsFor ?? ((setId: string) => roleEvaluationRunListFor(db, setId));
  /** 评测留档是否真实引用本预登记：只认结构化字段 preregistrationDigest / preregistrationId
   *  （如 gate 落库回执 gate.preregistrationDigest）；不按时间或字符串包含关系猜测。 */
  const referencesPreregistration = (value: unknown, record: RoleEvaluationPreregistrationRecord): boolean => {
    if (value === null || typeof value !== 'object') return false;
    if (Array.isArray(value)) return value.some((item) => referencesPreregistration(item, record));
    const obj = value as Record<string, unknown>;
    if (obj.preregistrationDigest === record.digest
        || obj.preregistrationId === record.preregistrationId) return true;
    return Object.values(obj).some((item) =>
      item !== null && typeof item === 'object' && referencesPreregistration(item, record));
  };
  /** 同绑定同内容是否已被一轮评测真实消耗：只认 verdict 中明确关联本登记的评测记录；
   *  无关拒绝行、时间上晚于登记的其他记录不算消耗（CR03），不据此合并或拆新轮。 */
  const evaluationConsumed = (record: RoleEvaluationPreregistrationRecord): boolean => {
    for (const run of runsFor(record.setId)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(run.verdict));
      } catch {
        continue; // 非 JSON 记录不是可核对的关联评测，不作为消耗依据
      }
      if (referencesPreregistration(parsed, record)) return true;
    }
    return false;
  };
  return {
    register(input, actor, binding) {
      if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        throw new PlatformError('ROLE_EVALUATION_INPUT_INVALID', '预登记入参必须是对象');
      }
      if (binding === null || typeof binding !== 'object' || Array.isArray(binding)) {
        throw new PlatformError('ROLE_EVALUATION_INPUT_INVALID', '预登记必须绑定租户与项目');
      }
      const by = requireToken(actor, 'actor');
      const tenantId = requireToken(binding.tenantId, 'tenantId');
      const projectId = requireToken(binding.projectId, 'projectId');
      const setId = requireToken(input.setId, 'setId');
      const roleId = requireToken(input.roleId, 'roleId');
      const scenarioId = requireToken(input.scenarioId, 'scenarioId');
      // 客户端自报的租户/项目与受信上下文不一致即拒；一致也不进入密封正文，绑定只认受信上下文。
      for (const [field, expected] of [['tenantId', tenantId], ['orgId', tenantId], ['projectId', projectId]] as const) {
        const reported = input[field];
        if (reported !== undefined && reported !== null && reported !== expected) {
          throw new PlatformError('PREREGISTRATION_MISMATCH', `预登记自报 ${field} 与受信上下文不一致`);
        }
      }
      // 客户端自报的 now/sealed/digest/id 与绑定字段一律剥掉：封存时刻与摘要只由服务端生成。
      const body = { ...input } as Record<string, unknown>;
      delete body.now;
      delete body.sealed;
      delete body.preregistrationDigest;
      delete body.preregistrationId;
      delete body.tenantId;
      delete body.orgId;
      delete body.projectId;
      // 预登记正文绑定评测集：evaluationSet.setId 以登记入参 setId 为准，防跨集引用。
      const evaluationSet = body.evaluationSet !== undefined && body.evaluationSet !== null
        ? { ...(body.evaluationSet as Record<string, unknown>), setId }
        : { setId };
      // CR04：服务端登记时刻必须是可严格解析的真实时刻（带时区 ISO-8601）。
      const nowRaw = deps.now();
      if (parseStrictInstant(nowRaw) === undefined) {
        throw new PlatformError('PREREGISTRATION_INVALID', '服务端登记时刻无效');
      }
      const sealed = createPreregistration({
        ...(body as unknown as PreregistrationInput),
        evaluationSet,
        now: nowRaw,
      }).seal();
      const digest = computePreregistrationDigest(sealed as unknown as Record<string, unknown>);
      const snapshot = JSON.parse(canonicalJson({ ...sealed })) as Record<string, unknown>;
      const contentKey = contentKeyOf(snapshot);
      // CR03 幂等重放：同绑定同主体同内容（不含服务端时刻）且尚未被评测轮消耗 → 返回原登记；
      // 已被消耗后再次提交同内容视为合法新轮，新登记不合并。旧库缺绑定行不命中此查询。
      let existingRows: RoleEvaluationPreregistrationRecord[];
      try {
        existingRows = roleEvaluationPreregistrationListByBinding(db, {
          tenantId, projectId, setId, roleId, scenarioId, createdBy: by,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/(tenant_id|project_id)/i.test(message) && /(column|no such)/i.test(message)) {
          throw new PlatformError(
            'ROLE_EVALUATION_STORAGE_NOT_MIGRATED',
            '预登记留档表缺租户/项目列，请先执行 schema-ladder 迁移',
          );
        }
        throw error;
      }
      const candidates = existingRows
        .filter((record) => {
          try {
            return contentKeyOf(record.content) === contentKey;
          } catch {
            return false;
          }
        })
        .map((record) => ({ record, registeredMs: parseStrictInstant(record.registeredAt) }))
        .filter((entry): entry is { record: RoleEvaluationPreregistrationRecord; registeredMs: number } =>
          entry.registeredMs !== undefined)
        .sort((left, right) => right.registeredMs - left.registeredMs
          || left.record.preregistrationId.localeCompare(right.record.preregistrationId));
      const latest = candidates[0];
      if (latest !== undefined && !evaluationConsumed(latest.record)) {
        return publicOf(latest.record);
      }
      const record: RoleEvaluationPreregistrationRecord = {
        preregistrationId: String(sealed.preregistrationId),
        digest,
        tenantId,
        projectId,
        setId,
        roleId,
        scenarioId,
        content: snapshot,
        registeredAt: String(sealed.now),
        createdBy: by,
      };
      try {
        roleEvaluationPreregistrationInsert(db, record);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/unique/i.test(message)) {
          // 同 id 冲突只允许同绑定同内容的真实重放（同毫秒重试）；已被消耗的同内容新轮不合并。
          const existing = roleEvaluationPreregistrationGetById(db, record.preregistrationId);
          if (existing !== undefined && existing.digest === record.digest
              && existing.tenantId === tenantId && existing.projectId === projectId
              && existing.setId === setId && existing.roleId === roleId
              && existing.scenarioId === scenarioId && existing.createdBy === by
              && !evaluationConsumed(existing)) {
            return publicOf(existing);
          }
          throw new PlatformError('PREREGISTRATION_INVALID', '预登记登记写入冲突');
        }
        // 兼顾新旧库：旧库未补租户/项目列时显式拒绝（不静默丢绑定、不回退到无绑定写入）。
        if (/(tenant_id|project_id)/i.test(message) && /(column|no such)/i.test(message)) {
          throw new PlatformError(
            'ROLE_EVALUATION_STORAGE_NOT_MIGRATED',
            '预登记留档表缺租户/项目列，请先执行 schema-ladder 迁移',
          );
        }
        throw error;
      }
      return publicOf(record);
    },
    get: (preregistrationId) => {
      requireToken(preregistrationId, 'preregistrationId');
      const record = roleEvaluationPreregistrationGetById(db, preregistrationId);
      return record === undefined ? undefined : publicOf(record);
    },
  };
}

/** 评测判定用：按 id 取服务端留档并复算摘要；缺失、被篡改、复算不符或登记时刻与封存时刻不一致
 *  一律拒绝，不采信客户端对象。时刻按真实 epoch ms 严格校验（CR04）。 */
export function requireSealedPreregistration(
  record: RoleEvaluationPreregistrationRecord | undefined,
  preregistrationId: string,
): Record<string, unknown> {
  if (record === undefined) {
    throw new PlatformError('ROLE_EVALUATION_PREREG_NOT_FOUND', `预登记 ${preregistrationId} 不存在`);
  }
  const content = record.content;
  if (content.sealed !== true || content.preregistrationDigest !== record.digest
      || computePreregistrationDigest(content) !== record.digest) {
    throw new PlatformError('PREREGISTRATION_DIGEST_INVALID', `预登记 ${preregistrationId} 留档摘要复算不符`);
  }
  const sealedAt = parseStrictInstant(content.now);
  if (sealedAt === undefined) {
    throw new PlatformError('PREREGISTRATION_DIGEST_INVALID', `预登记 ${preregistrationId} 缺少有效封存时刻`);
  }
  const registeredAt = parseStrictInstant(record.registeredAt);
  if (registeredAt === undefined || registeredAt !== sealedAt) {
    throw new PlatformError('PREREGISTRATION_DIGEST_INVALID', `预登记 ${preregistrationId} 登记时刻与封存时刻不一致`);
  }
  return content;
}

/** 审计兜底用的随机 id（gate 拒绝尝试落库时标识本次尝试）。 */
export const newAuditRunId = (): string => randomUUID();
