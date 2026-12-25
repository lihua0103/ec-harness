/** 差异报告的接线层（DLV-06）：把 Run 读取、发现项、放行回执与鉴权装成报告服务的依赖，再把路由请求
 *  转给 change-report-routes.ts 的入口。只做装配与转调，不写库、不做分类；事实构造仍由 change-facts.ts 负责。
 *  structure 类没有任何数据源，一律置 null，不从其他类推导；environment 取放行回执的最新一条。
 *  http.ts 的挂接由后续任务完成。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import type { PlatformAction, Principal } from '../policy.js';
import type { RunRecord } from '../store.js';
import { releaseReceiptLatest } from '../release-receipt-store.js';
import { createChangeReportService } from '../delivery/change-report-service.js';
import type { ChangeFactsRun, ChangeFindingFact } from '../delivery/change-facts.js';
import {
  handleChangeReportRequest,
  type ChangeReportRouteResult,
} from '../delivery/change-report-routes.js';

/** 工厂依赖：Run 与发现项的读口、放行回执所在的库、鉴权与时钟；原样透传，不做缺省补齐。
 *  runGet 必须按主体取 Run（生产接 service.getRun，含 Run 归属鉴权）：C-01 修复后差异报告
 *  的 Run 可见性由它负责，本层不再直接按裸 runId 读库。 */
export interface ChangeReportWiringDeps {
  runGet(runId: string, principal: Principal): RunRecord | undefined;
  findings(runId: string): readonly ChangeFindingFact[];
  /** 放行回执表的库句柄，只读用于取 environment。 */
  db: PgConnection;
  authorize(principal: Principal, action: PlatformAction): void;
  now?(): string;
}

/** 接线结果：handle 与路由入口同形，未命中返回 null，错误原样抛给挂接方。 */
export interface ChangeReportWiring {
  handle(
    method: string,
    segments: readonly string[],
    query: URLSearchParams,
    readJsonBody: () => Promise<unknown>,
    principal: Principal,
  ): Promise<ChangeReportRouteResult | null>;
}

/** 空串与缺失同口径：按「该侧取不到事实」处理，不拼出伪值。 */
const given = (value: string | null | undefined): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;

/** 创建接线：服务只构造一次，handle 复用同一个服务实例。
 *  runOf 把主体带进 runGet（生产即 service.getRun 的 Run 归属鉴权）：不存在抛 RUN_NOT_FOUND，
 *  不可见按鉴权拒绝；本层不自己做可见性过滤，也不把主体丢掉再读库。 */
export function createChangeReportWiring(deps: ChangeReportWiringDeps): ChangeReportWiring {
  /** Run 记录投影成取数形状：发现项、放行环境随 Run 附带，structure 无源置 null。 */
  const runOf = (runId: string, principal: Principal): ChangeFactsRun => {
    const run = deps.runGet(runId, principal);
    if (run === undefined) throw new PlatformError('RUN_NOT_FOUND', runId);
    const appId = given(run.appId);
    const appVersion = given(run.appVersion);
    const releaseDigest = given(run.releaseDigest);
    const receipt =
      appId === null || appVersion === null || releaseDigest === null
        ? undefined
        : releaseReceiptLatest(deps.db, appId, appVersion, releaseDigest);
    return {
      ...run,
      findings: deps.findings(runId),
      structure: null,
      environment: receipt === undefined ? null : receipt.environment,
    };
  };

  const service = createChangeReportService({
    runOf: (runId, principal) => runOf(runId, principal),
    authorize: deps.authorize,
    ...(deps.now === undefined ? {} : { now: deps.now }),
  });

  return {
    handle: (method, segments, query, readJsonBody, principal) =>
      handleChangeReportRequest(
        { service, authorize: deps.authorize },
        { method, segments, query, readJsonBody, principal },
      ),
  };
}
