/** 平台侧原生会话主体治理（ADR-0014 §5 缺口收口）。
 *
 *  创建权限门（policy.authorize）之外，企业还需要三件平台侧能力：
 *  1. 主体撤权登记：身份源尚未同步或事后追认时，平台可直接把一个主体标为 REVOKED；
 *  2. 撤权联动在途处置：该主体仍处于 RECORDED 的提交意图当场落 REJECTED，防止撤销后仍被推进；
 *  3. 治理拒绝专项审计：每次因撤权被拒的动作都留一条 SESSION_GOVERNANCE_DENIED，可按主体检索。
 *
 *  登记缺省即信任：没有登记行的主体照常放行；一旦登记为 REVOKED，bind/submit/ack/consume
 *  全部先拒后审。ACCEPTED/CONSUMED/UNKNOWN 的历史事实不改写——只把影响面如实记进审计 detail。
 */
import { PlatformError } from './registry.js';
import {
  PlatformStorePort,
  type GovernedSessionSubjectRecord,
  type GovernedSubjectState,
  type SubmissionRecord,
} from './store.js';

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const SUBJECT_STATES: GovernedSubjectState[] = ['ACTIVE', 'REVOKED'];

const requireSubjectId = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw new PlatformError('GOVERNED_SUBJECT_INVALID', field);
  return value;
};

const requireReason = (value: unknown): string => {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 500 || /[\u0000-\u001f]/.test(value)) {
    throw new PlatformError('GOVERNED_SUBJECT_INVALID', 'reason');
  }
  return value.trim();
};

export class SessionGovernanceRepository {
  constructor(private readonly store: PlatformStorePort) {}

  /** 平台侧撤权：登记行不存在时以 revision=1 首次写入 REVOKED；已存在时按期望修订号 CAS。
   *  联动在途处置在同一事务里完成：该主体全部 RECORDED 意图当场转 REJECTED 并逐条留审计；
   *  ACCEPTED/UNKNOWN 不改状态，影响计数写进撤权审计的 detail。 */
  revoke(subjectId: string, reason: string, expectedRevision: number | undefined, actor: string): GovernedSessionSubjectRecord {
    const id = requireSubjectId(subjectId, 'subjectId');
    const trimmed = requireReason(reason);
    if (typeof actor !== 'string' || !actor) throw new PlatformError('GOVERNED_SUBJECT_INVALID', 'actor');
    return this.store.transaction(() => {
      const current = this.store.governedSubjectGet(id);
      const now = new Date().toISOString();
      let record: GovernedSessionSubjectRecord;
      if (current === undefined) {
        record = {
          subjectId: id,
          state: 'REVOKED',
          reason: trimmed,
          revision: 1,
          createdBy: actor,
          createdAt: now,
          updatedAt: now,
        };
        this.store.governedSubjectInsert(record);
      } else {
        if (expectedRevision !== undefined && current.revision !== expectedRevision) {
          throw new PlatformError('GOVERNED_SUBJECT_REVISION_STALE', `${id}:${current.revision}`);
        }
        record = {
          ...current,
          state: 'REVOKED',
          reason: trimmed,
          revision: current.revision + 1,
          updatedAt: now,
        };
        if (!this.store.governedSubjectUpdate(record, current.revision)) {
          throw new PlatformError('GOVERNED_SUBJECT_REVISION_STALE', `${id}:${current.revision}`);
        }
      }
      // 撤权联动：在途 RECORDED 意图当场作废；其它状态如实计数，不伪造处置。
      const inFlight = this.store.submissionsForSubject(id);
      let discarded = 0;
      const untouched: Record<string, number> = {};
      for (const submission of inFlight) {
        if (submission.state === 'RECORDED') {
          const next: SubmissionRecord = { ...submission, state: 'REJECTED', updatedAt: now };
          if (!this.store.submissionUpdate(next, submission.state)) {
            throw new PlatformError('SUBMISSION_STATE_STALE', `${submission.submissionId}:${submission.state}`);
          }
          this.store.audit(actor, 'SESSION_SUBMISSION_REVOKED', submission.workId, {
            submissionId: submission.submissionId, subjectId: id, from: 'RECORDED', to: 'REJECTED',
          });
          discarded += 1;
        } else {
          untouched[submission.state] = (untouched[submission.state] ?? 0) + 1;
        }
      }
      this.store.audit(actor, 'SESSION_SUBJECT_REVOKED', id, {
        reason: trimmed, revision: record.revision,
        discardedSubmissions: discarded,
        ...(Object.keys(untouched).length > 0 ? { untouchedSubmissions: untouched } : {}),
      });
      return record;
    });
  }

  /** 恢复：只对已登记主体有效；登记不存在不存在「默认 ACTIVE 的恢复」这一动作。 */
  reinstate(subjectId: string, expectedRevision: number, actor: string): GovernedSessionSubjectRecord {
    const id = requireSubjectId(subjectId, 'subjectId');
    if (typeof actor !== 'string' || !actor) throw new PlatformError('GOVERNED_SUBJECT_INVALID', 'actor');
    return this.store.transaction(() => {
      const current = this.store.governedSubjectGet(id);
      if (current === undefined) throw new PlatformError('GOVERNED_SUBJECT_NOT_FOUND', id);
      if (current.revision !== expectedRevision) {
        throw new PlatformError('GOVERNED_SUBJECT_REVISION_STALE', `${id}:${current.revision}`);
      }
      if (current.state === 'ACTIVE') return current;
      const now = new Date().toISOString();
      const record: GovernedSessionSubjectRecord = {
        ...current, state: 'ACTIVE', revision: current.revision + 1, updatedAt: now,
      };
      if (!this.store.governedSubjectUpdate(record, current.revision)) {
        throw new PlatformError('GOVERNED_SUBJECT_REVISION_STALE', `${id}:${current.revision}`);
      }
      this.store.audit(actor, 'SESSION_SUBJECT_REINSTATED', id, { revision: record.revision });
      return record;
    });
  }

  /** 治理门：REVOKED 主体先留一条专项拒绝审计，再抛稳定错误码；未登记主体放行（默认信任）。 */
  requireActive(subjectId: string, actor: string, action: string): void {
    const record = this.store.governedSubjectGet(subjectId);
    if (record === undefined || record.state === 'ACTIVE') return;
    this.store.audit(actor, 'SESSION_GOVERNANCE_DENIED', subjectId, { action });
    throw new PlatformError('SESSION_SUBJECT_REVOKED', `${subjectId}:${action}`);
  }

  list(): GovernedSessionSubjectRecord[] {
    return this.store.governedSubjectList();
  }

  get(subjectId: string): GovernedSessionSubjectRecord | undefined {
    return this.store.governedSubjectGet(subjectId);
  }
}

export const GOVERNED_SUBJECT_STATES = SUBJECT_STATES;
