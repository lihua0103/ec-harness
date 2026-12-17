/** ISO-01 隔离取证服务：把三项探针接成可执行检查——collect() 真正调用探针、汇总三态结论并
 *  落库；list() 读回固定顺序的证据。没有探针的项既不算通过也不算失败，如实记 UNVERIFIED
 *  并在 evidence 里写明缺哪项能力。ISO-02 的容器试点复用同一张表，行名 container-pilot。 */
import type { PgConnection } from '../pg/pg-connection.js';
import {
  collectIsolationEvidenceStatus,
  isolationEvidenceList,
  isolationEvidenceUpsert,
  isolationEvidenceUpsertItem,
  type IsolationEvidenceName,
  type IsolationEvidenceStatusReport,
  type IsolationEvidenceStatusItem,
  type IsolationProbes,
  type IsolationVerdict,
} from './isolation-evidence.js';
import { CONTAINER_PILOT_EVIDENCE_NAME, type ContainerPilotResult } from './container-pilot.js';

/** 取证服务：探针工厂每次 collect 重新取，便于探针读到最新观测。 */
export interface IsolationEvidenceService {
  collect(): IsolationEvidenceStatusReport;
  list(): IsolationEvidenceStatusItem[];
  /** ISO-02：把一次容器试点的三态结论覆盖写入 isolation_evidence。 */
  recordContainerPilot(result: ContainerPilotResult): void;
}

/** 落库行 → 三态结论：evidence 以 UNVERIFIED 开头即视为未取证（弱于通过，强于判否）。 */
function verdictOf(name: IsolationEvidenceName, ok: boolean, evidence: string): IsolationVerdict {
  if (ok) return 'PASS';
  return evidence.startsWith('UNVERIFIED') ? 'UNVERIFIED' : 'FAIL';
}

/** 创建取证服务。输入：库、探针工厂与时刻函数；collect 有写副作用（三行覆盖写），list 只读。 */
export function createIsolationEvidenceService(input: {
  db: PgConnection;
  probes: () => IsolationProbes;
  now: () => string;
}): IsolationEvidenceService {
  return {
    collect() {
      const report = collectIsolationEvidenceStatus(input.probes(), input.now());
      isolationEvidenceUpsert(input.db, report);
      return report;
    },
    list() {
      return isolationEvidenceList(input.db).map((item) => ({
        ...item,
        verdict: verdictOf(item.name, item.ok, item.evidence),
      }));
    },
    recordContainerPilot(result) {
      isolationEvidenceUpsertItem(
        input.db,
        CONTAINER_PILOT_EVIDENCE_NAME,
        result.outcome === 'PASS',
        result.outcome === 'UNVERIFIED' ? `UNVERIFIED: ${result.detail}` : result.detail,
        input.now(),
      );
    },
  };
}
