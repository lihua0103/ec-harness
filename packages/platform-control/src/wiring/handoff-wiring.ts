/** 外部系统交接的接线层（DLV-08）：把台账行读写、id 与时钟、鉴权与 Work 访问判定装成
 *  handoff-routes.ts 需要的依赖，再把路由请求转给入口。只做装配与转调，不做判定；
 *  鉴权动作仍由路由按 'work.read' / 'work.delivery' 发起，本模块不旁路。
 *  http.ts 的挂接由后续任务完成。 */
import type { HandoffRecord } from '@ec-clinical/platform-runtime';
import type { Principal } from '../policy.js';
import type { DataSecurityConfig } from '../security/data-security.js';
import type { HandoffRow } from '../delivery/handoff-store.js';
import { createHandoffService } from '../delivery/handoff-service.js';
import {
  handleHandoffRequest,
  type HandoffRouteAction,
  type HandoffRouteResult,
} from '../delivery/handoff-routes.js';

/** 台账行读写的端口形状：与 PlatformStore 的 handoffUpsert / handoffGet / handoffsForWork 同口径，可直传。 */
export interface HandoffStorePorts {
  handoffUpsert(row: HandoffRow, expectedRevision?: number | null): void;
  handoffGet(handoffId: string): HandoffRow | undefined;
  handoffsForWork(workId: string): HandoffRow[];
}

/** 工厂依赖：台账端口、id 与时钟、鉴权与 Work 访问判定；后两者原样透传，不做缺省补齐。 */
export interface HandoffWiringDeps {
  store: HandoffStorePorts;
  /** 新交接的 id 生成器；缺省由路由用随机 UUID。 */
  newId?(): string;
  now(): string;
  authorize(principal: Principal, action: HandoffRouteAction): void;
  /** 主体能否访问该 Work：无权时抛错；路由随后按 HANDOFF_NOT_FOUND 拒绝，不泄露存在性。 */
  canAccessWork(principal: Principal, workId: string): void;
  /** 出口脱敏开关（ENG-04）：原样透传给路由，缺省等同关闭。 */
  dataSecurity?: DataSecurityConfig;
  /** R03：调用者是否为授权整合岗；原样透传给路由，缺省按未授权处理（失败关闭）。 */
  isIntegrationAuthorized?(principal: Principal, workId: string): boolean;
  /** R03：交接摘要的阈值改写被屏蔽时记一条审计；原样透传给路由，缺省不记。 */
  audit?(actorId: string, event: string, subject: string, detail: Record<string, unknown>): void;
}

/** 接线结果：handle 与路由入口同形，未命中返回 null，错误原样抛给挂接方。 */
export interface HandoffWiring {
  handle(
    method: string,
    segments: readonly string[],
    query: URLSearchParams,
    readJsonBody: () => Promise<unknown>,
    principal: Principal,
  ): Promise<HandoffRouteResult | null>;
}

/** 台账行 → 整条记录：record 列本就是 HandoffRecord 的规范 JSON，按原样解出；只读。 */
const recordOf = (row: HandoffRow): HandoffRecord => JSON.parse(row.record) as HandoffRecord;

/** 创建接线：服务只构造一次，handle 复用同一个服务实例。 */
export function createHandoffWiring(deps: HandoffWiringDeps): HandoffWiring {
  const store = deps.store;
  const service = createHandoffService({
    upsert: (row, expectedRevision) => store.handoffUpsert(row, expectedRevision),
    get: (handoffId) => store.handoffGet(handoffId),
    forWork: (workId) => store.handoffsForWork(workId),
    now: deps.now,
  });
  return {
    handle: (method, segments, query, readJsonBody, principal) =>
      handleHandoffRequest({
        service,
        get: (handoffId) => {
          const row = store.handoffGet(handoffId);
          return row === undefined ? undefined : recordOf(row);
        },
        ...(deps.newId === undefined ? {} : { newId: deps.newId }),
        now: deps.now,
        authorize: deps.authorize,
        canAccessWork: deps.canAccessWork,
        ...(deps.dataSecurity === undefined ? {} : { dataSecurity: deps.dataSecurity }),
        ...(deps.isIntegrationAuthorized === undefined
          ? {}
          : { isIntegrationAuthorized: deps.isIntegrationAuthorized }),
        ...(deps.audit === undefined ? {} : { audit: deps.audit }),
      }, { method, segments, query, readJsonBody, principal }),
  };
}
