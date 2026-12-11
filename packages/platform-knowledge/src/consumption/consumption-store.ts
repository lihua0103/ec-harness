/** KNW-22：修订生命周期与消费许可的存储读写面（挂在 KnowledgeStore.consumption）。
 *
 *  只做行与对象之间的映射和幂等写入，不 import 服务、网络；
 *  规范 JSON 复用 claims/claim-digest 的唯一出口 canonicalJson。
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from '../claims/claim-digest.js';
import type { ActivationDecision, ConsumptionLicense, RevisionLifecycle } from './license.js';

/** 一条修订当前的消费裁定：生命周期、可选激活决定，连同决定人、决定凭据引用与决定时间。 */
export interface RevisionLifecycleRecord {
  knowledgeId: string;
  revision: number;
  lifecycle: RevisionLifecycle;
  activation: ActivationDecision | null;
  decidedBy: string;
  decisionRef: string;
  decidedAt: string;
}

/** 一份已登记的消费许可：licenseId 为许可规范 JSON 的 sha256 十六进制。 */
export interface ConsumptionLicenseRecord {
  licenseId: string;
  knowledgeId: string;
  revision: number;
  license: ConsumptionLicense;
  createdAt: string;
}

/** 行 → 生命周期记录：activation 列存规范 JSON，NULL 表示尚未裁定。 */
function toLifecycleRecord(row: Record<string, unknown>): RevisionLifecycleRecord {
  return {
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    lifecycle: String(row.lifecycle) as RevisionLifecycle,
    activation: row.activation === null ? null : (JSON.parse(String(row.activation)) as ActivationDecision),
    decidedBy: String(row.decided_by),
    decisionRef: String(row.decision_ref),
    decidedAt: String(row.decided_at),
  };
}

/** 行 → 许可记录：document 列是许可规范 JSON 本身，读回即许可对象。 */
function toLicenseRecord(row: Record<string, unknown>): ConsumptionLicenseRecord {
  return {
    licenseId: String(row.license_id),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    license: JSON.parse(String(row.document)) as ConsumptionLicense,
    createdAt: String(row.created_at),
  };
}

/** licenseId = 许可规范 JSON 的 sha256 十六进制：字段与取值完全一致的许可得到同一个 id，登记因此幂等。 */
function licenseIdOf(document: string): string {
  return createHash('sha256').update(document).digest('hex');
}

/** 消费数据面读写面：生命周期按主键覆盖写，许可按内容摘要幂等登记。 */
export interface ConsumptionStore {
  /** 写入（或重裁覆盖）一条修订的消费裁定。 */
  lifecyclePut(record: RevisionLifecycleRecord): void;
  /** 读一条修订的现行裁定；从未裁定时返回 undefined。 */
  lifecycleGet(knowledgeId: string, revision: number): RevisionLifecycleRecord | undefined;
  /** 登记一份消费许可：同一 license_id 已存在则不写并返回 inserted:false（幂等）。 */
  licenseInsert(knowledgeId: string, license: ConsumptionLicense, createdAt: string): { licenseId: string; inserted: boolean };
  /** 列出某修订名下的全部许可，按 created_at、license_id 排序；无数据返回空数组。 */
  licenseList(knowledgeId: string, revision: number): ConsumptionLicenseRecord[];
}

/** 建消费数据面读写面：语句在创建时预编译，行为与表结构（schema-consumption.ts）对应。 */
export function createConsumptionStore(db: DatabaseSync): ConsumptionStore {
  const putLifecycle = db.prepare(
    `INSERT INTO revision_lifecycles(knowledge_id,revision,lifecycle,activation,decided_by,decision_ref,decided_at)
     VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(knowledge_id,revision) DO UPDATE SET
       lifecycle=excluded.lifecycle,activation=excluded.activation,
       decided_by=excluded.decided_by,decision_ref=excluded.decision_ref,decided_at=excluded.decided_at`,
  );
  const getLifecycle = db.prepare('SELECT * FROM revision_lifecycles WHERE knowledge_id=? AND revision=?');
  const hasLicense = db.prepare('SELECT 1 AS present FROM consumption_licenses WHERE license_id=?');
  const insertLicense = db.prepare(
    `INSERT INTO consumption_licenses(license_id,knowledge_id,revision,subject,role,purpose,region,project_id,not_before,not_after,document,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const listLicenses = db.prepare(
    'SELECT * FROM consumption_licenses WHERE knowledge_id=? AND revision=? ORDER BY created_at, license_id',
  );
  return {
    lifecyclePut(record: RevisionLifecycleRecord): void {
      putLifecycle.run(
        record.knowledgeId,
        record.revision,
        record.lifecycle,
        record.activation === null ? null : canonicalJson(record.activation),
        record.decidedBy,
        record.decisionRef,
        record.decidedAt,
      );
    },
    lifecycleGet(knowledgeId: string, revision: number): RevisionLifecycleRecord | undefined {
      const row = getLifecycle.get(knowledgeId, revision);
      return row === undefined ? undefined : toLifecycleRecord(row);
    },
    licenseInsert(knowledgeId: string, license: ConsumptionLicense, createdAt: string): { licenseId: string; inserted: boolean } {
      const document = canonicalJson(license);
      const licenseId = licenseIdOf(document);
      if (hasLicense.get(licenseId) !== undefined) return { licenseId, inserted: false };
      insertLicense.run(
        licenseId,
        knowledgeId,
        license.revision,
        license.subject,
        license.role,
        license.purpose,
        license.region,
        license.projectId ?? null,
        license.notBefore,
        license.notAfter,
        document,
        createdAt,
      );
      return { licenseId, inserted: true };
    },
    licenseList(knowledgeId: string, revision: number): ConsumptionLicenseRecord[] {
      return listLicenses.all(knowledgeId, revision).map(toLicenseRecord);
    },
  };
}
