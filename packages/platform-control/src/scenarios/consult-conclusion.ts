/** 会诊结论（SCN-09）：会诊队形的产出必须是结构化结论——每个议题带结论与证据引用，异议单独成
 *  条；缺失或引用为空即整条拒绝（不落库、不驱动后续判定）。本模块只解析与存取，不读业务正文。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';

/** 会诊结论在 Run 结果里的字段名（终态自动登记与手工登记共用）。 */
export const CONSULT_CONCLUSION_FIELD = 'consultConclusion';

/** 一条议题结论：议题、结论、至少一条证据引用。 */
export interface ConsultConclusionItem {
  topic: string;
  conclusion: string;
  evidenceRefs: string[];
}

/** 一条异议：议题、立场、至少一条证据引用。 */
export interface ConsultDissent {
  topic: string;
  position: string;
  evidenceRefs: string[];
}

/** 结构化会诊结论：总述 + 至少一条议题结论 + 异议清单（可为空，但键必须存在）。 */
export interface ConsultConclusion {
  summary: string;
  conclusions: ConsultConclusionItem[];
  dissents: ConsultDissent[];
}

/** 会诊结论一行的内存形态。 */
export interface ConsultConclusionRecord {
  runId: string;
  formationId?: string;
  stepId?: string;
  conclusion: ConsultConclusion;
  recordedBy: string;
  recordedAt: string;
}

const MAX_TEXT = 2000;
const MAX_REF = 300;
const MAX_ITEMS = 50;

const text = (value: unknown, field: string, max: number): string => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new PlatformError('CONSULT_CONCLUSION_INVALID', field);
  }
  return value.trim();
};

const refs = (value: unknown, field: string): string[] => {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ITEMS) {
    throw new PlatformError('CONSULT_CONCLUSION_INVALID', field);
  }
  return value.map((item, index) => text(item, `${field}[${index}]`, MAX_REF));
};

const plainObject = (value: unknown, field: string): Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('CONSULT_CONCLUSION_INVALID', field);
  }
  return value as Record<string, unknown>;
};

/** 解析并校验结构化会诊结论：总述非空、至少一条议题结论、异议键必须是数组（可为空），
 *  每条结论/异议都必须带至少一条非空证据引用。任何一项不满足即 CONSULT_CONCLUSION_INVALID。 */
export function parseConsultConclusion(value: unknown): ConsultConclusion {
  const body = plainObject(value, 'consultConclusion');
  const summary = text(body.summary, 'summary', MAX_TEXT);
  if (!Array.isArray(body.conclusions) || body.conclusions.length === 0 || body.conclusions.length > MAX_ITEMS) {
    throw new PlatformError('CONSULT_CONCLUSION_INVALID', 'conclusions');
  }
  const conclusions = body.conclusions.map((item, index) => {
    const row = plainObject(item, `conclusions[${index}]`);
    return {
      topic: text(row.topic, `conclusions[${index}].topic`, MAX_REF),
      conclusion: text(row.conclusion, `conclusions[${index}].conclusion`, MAX_TEXT),
      evidenceRefs: refs(row.evidenceRefs, `conclusions[${index}].evidenceRefs`),
    };
  });
  if (!Array.isArray(body.dissents) || body.dissents.length > MAX_ITEMS) {
    throw new PlatformError('CONSULT_CONCLUSION_INVALID', 'dissents');
  }
  const dissents = body.dissents.map((item, index) => {
    const row = plainObject(item, `dissents[${index}]`);
    return {
      topic: text(row.topic, `dissents[${index}].topic`, MAX_REF),
      position: text(row.position, `dissents[${index}].position`, MAX_TEXT),
      evidenceRefs: refs(row.evidenceRefs, `dissents[${index}].evidenceRefs`),
    };
  });
  return { summary, conclusions, dissents };
}

/** 建表：一个 Run 至多一条会诊结论（重登记覆盖），CREATE TABLE IF NOT EXISTS。 */
export function applyConsultConclusionSchema(db: PgConnection): void {
  db.exec(`CREATE TABLE IF NOT EXISTS consult_conclusions(
    run_id TEXT PRIMARY KEY,
    formation_id TEXT,
    step_id TEXT,
    body TEXT NOT NULL,
    recorded_by TEXT NOT NULL,
    recorded_at TEXT NOT NULL
  )`);
}

/** 落一条会诊结论（同 Run 覆盖）；不自带事务。 */
export function consultConclusionPut(db: PgConnection, record: ConsultConclusionRecord): void {
  db.prepare(
    `INSERT INTO consult_conclusions(run_id,formation_id,step_id,body,recorded_by,recorded_at)
     VALUES(?,?,?,?,?,?)
     ON CONFLICT(run_id) DO UPDATE SET formation_id=excluded.formation_id, step_id=excluded.step_id,
       body=excluded.body, recorded_by=excluded.recorded_by, recorded_at=excluded.recorded_at`,
  ).run(
    record.runId,
    record.formationId ?? null,
    record.stepId ?? null,
    JSON.stringify(record.conclusion),
    record.recordedBy,
    record.recordedAt,
  );
}

/** 按 Run 读会诊结论；没有返回 undefined。只读。 */
export function consultConclusionOf(db: PgConnection, runId: string): ConsultConclusionRecord | undefined {
  const row = db.prepare('SELECT * FROM consult_conclusions WHERE run_id=?').get(runId);
  if (row === undefined) return undefined;
  return {
    runId: String(row.run_id),
    ...(row.formation_id === null || row.formation_id === undefined ? {} : { formationId: String(row.formation_id) }),
    ...(row.step_id === null || row.step_id === undefined ? {} : { stepId: String(row.step_id) }),
    conclusion: parseConsultConclusion(JSON.parse(String(row.body))),
    recordedBy: String(row.recorded_by),
    recordedAt: String(row.recorded_at),
  };
}
