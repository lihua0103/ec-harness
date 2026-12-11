/** 控制面全局停止服务：停止开关的查看、触发、解除与解除后的派发重启编排层。
 *
 *  只依赖注入的最小端口（全局停止端口、鉴权、重启入口与时钟），不持 PlatformStore、不碰 db；
 *  状态机与错误码全部由 autonomy/global-stop-guard.ts 透传，本模块只做「鉴权 → 调守卫 → 解除后重启」。
 *  http.ts 与 service.ts 的接线由后续任务完成。 */
import type { GlobalStopResult } from '@ec-clinical/platform-runtime';
import type { PlatformAction, Principal, ResourceScope } from '../policy.js';
import type { GlobalStopPorts } from './global-stop-guard.js';
import { globalStopView, releaseStop, triggerStop } from './global-stop-guard.js';

/** 本模块使用的授权动作；接线时并入 PlatformAction，本文件不改 policy.ts。 */
export type GlobalStopAction = 'global-stop.read' | 'global-stop.trigger' | 'global-stop.release';

/** 触发入参：原因只供调用方记操作审计，内核触发入参不含原因。 */
export interface GlobalStopTriggerRequest {
  reason?: string;
}

/** 解除入参：第二确认人必填（内核要求与操作者不同人），备注只供调用方记操作审计。 */
export interface GlobalStopReleaseRequest {
  confirmationBy: string;
  note?: string;
}

/** 解除结果：内核返回的状态与事件，外加重启入口的返回数（rearmed）。 */
export interface GlobalStopReleaseResult extends GlobalStopResult {
  rearmed: number;
}

/** 全局停止服务的依赖：端口、鉴权、解除后的派发重启与时钟。 */
export interface GlobalStopServiceDeps {
  ports(): GlobalStopPorts;
  authorize(principal: Principal, action: PlatformAction, resource?: ResourceScope): void;
  /** 解除后重新放行受阻的派发：入参为受阻错误码与上限，返回实际重启的条数。 */
  rearm(lastError: string, limit: number): number;
  now(): string;
}

/** 解除后重启的受阻错误码与单轮上限；与派发守卫抛出的错误码同源。 */
const REARM_ERROR = 'GLOBAL_STOP_DISPATCH_BLOCKED';
const REARM_LIMIT = 200;

/** 全局停止服务：三个方法都先鉴权再动作，状态与错误口径以内核为准。 */
export class GlobalStopService {
  constructor(private readonly deps: GlobalStopServiceDeps) {}

  /** 当前状态视图：authorize global-stop.read → 读存储还原状态；只读。 */
  view(principal: Principal): ReturnType<typeof globalStopView> {
    this.deps.authorize(principal, 'global-stop.read');
    return globalStopView(this.deps.ports());
  }

  /** 触发停止：authorize global-stop.trigger → 内核判重并递增 epoch；已激活由内核抛
   *  GLOBAL_STOP_ALREADY_ACTIVE，不写库。 */
  trigger(request: GlobalStopTriggerRequest, principal: Principal): GlobalStopResult {
    this.deps.authorize(principal, 'global-stop.trigger');
    return triggerStop(this.deps.ports(), { actor: principal.actorId, at: this.deps.now() });
  }

  /** 解除停止：authorize global-stop.release → 内核校验第二确认 → 成功后调 rearm 重启派发，
   *  返回数放进结果的 rearmed 字段。 */
  release(request: GlobalStopReleaseRequest, principal: Principal): GlobalStopReleaseResult {
    this.deps.authorize(principal, 'global-stop.release');
    const result = releaseStop(this.deps.ports(), {
      actor: principal.actorId,
      at: this.deps.now(),
      confirmationBy: request.confirmationBy,
    });
    return { ...result, rearmed: this.deps.rearm(REARM_ERROR, REARM_LIMIT) };
  }
}

/** 全局停止服务工厂：与其它数据服务同形，返回持有依赖的实例。 */
export function createGlobalStopService(deps: GlobalStopServiceDeps): GlobalStopService {
  return new GlobalStopService(deps);
}
