/** 训练控制面的接线层：把服务依赖（台账端口、鉴权口与可选时钟）装成工厂，再把路由请求转给
 *  training-routes.ts 的入口。只做装配与转调，不读台账、不做判定；鉴权动作仍由服务自己按
 *  'training.read' / 'training.manage' 发起，本模块不旁路。
 *  http.ts 的挂接由后续任务完成。 */
import type { Principal, ResourceScope } from '../policy.js';
import {
  createTrainingService,
  type TrainingLedgerPort,
  type TrainingServiceAction,
} from '../training/training-http-service.js';
import {
  handleTrainingRequest,
  type TrainingRouteResult,
} from '../training/training-routes.js';

/** 工厂依赖：与服务的依赖同口径，原样透传，不做缺省补齐。 */
export interface TrainingWiringDeps {
  ledger: TrainingLedgerPort;
  authorize(principal: Principal, action: TrainingServiceAction, resource?: ResourceScope): void;
  now?(): string;
}

/** 接线结果：handle 与路由入口同形，未命中返回 null，错误原样抛给挂接方。 */
export interface TrainingWiring {
  handle(
    method: string,
    segments: readonly string[],
    query: URLSearchParams,
    readJsonBody: () => Promise<unknown>,
    principal: Principal,
  ): Promise<TrainingRouteResult | null>;
}

/** 创建接线：服务只构造一次，handle 复用同一个服务实例。 */
export function createTrainingWiring(deps: TrainingWiringDeps): TrainingWiring {
  const service = createTrainingService({
    ledger: deps.ledger,
    authorize: deps.authorize,
    now: deps.now,
  });
  return {
    handle: (method, segments, query, readJsonBody, principal) =>
      handleTrainingRequest(service, { method, segments, query, readJsonBody, principal }),
  };
}
