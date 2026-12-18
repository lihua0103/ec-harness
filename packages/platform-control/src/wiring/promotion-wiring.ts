/** 晋级门的接线层：把库连接与时钟装成 role-evaluation-service，对外只暴露升档门入口。
 *  gate 原样转调服务的 promotionGate——只看该角色该场景最近一次评测结论，没有记录或未通过
 *  一律 allowed=false；本模块不重算通过率、不改阈值、不读时钟（now 由调用方给）、不旁路鉴权。 */
import type { PgConnection } from '../pg/pg-connection.js';
import {
  createRoleEvaluationService,
  type PromotionGate,
  type RoleEvaluationService,
  type RoleEvaluationServiceDeps,
} from '../training/role-evaluation-service.js';
import {
  roleEvaluationRunInsert,
  roleEvaluationRunListFor,
  roleEvaluationSetGetById,
  roleEvaluationSetGetByRoleScenario,
  roleEvaluationSetInsert,
  roleEvaluationSetList,
  roleEvaluationSetMarkLocked,
  roleEvaluationSetUpdate,
} from '../training/role-evaluation-store.js';

/** 工厂依赖：库连接与时钟；seenCaseIds 与服务的依赖同口径，生产模式缺失时拒绝升档。 */
export interface PromotionWiringDeps {
  db: PgConnection;
  now(): string;
  scoreWitness?: RoleEvaluationServiceDeps['scoreWitness'];
  seenCaseIds?(roleId: string, scenarioId: string): readonly string[];
}

/** 接线结果：升档门入口，结论形状与 role-evaluation-service 一致。 */
export interface PromotionWiring {
  gate(roleId: string, scenarioId: string): PromotionGate;
}

// HTTP 评测与宿主直接查晋级门共用同一套读写端口，避免遗漏训练/开发暴露清单。
export function wireRoleEvaluationService(deps: PromotionWiringDeps): RoleEvaluationService {
  const db = deps.db;
  return createRoleEvaluationService({
    get: (setId) => roleEvaluationSetGetById(db, setId),
    getByRoleScenario: (roleId, scenarioId) => roleEvaluationSetGetByRoleScenario(db, roleId, scenarioId),
    list: (filter) => roleEvaluationSetList(db, filter),
    insert: (record) => roleEvaluationSetInsert(db, record),
    update: (record, expectedRevision) => roleEvaluationSetUpdate(db, record, expectedRevision),
    markLocked: (record, expectedRevision) => roleEvaluationSetMarkLocked(db, record, expectedRevision),
    runInsert: (record) => roleEvaluationRunInsert(db, record),
    runListFor: (setId) => roleEvaluationRunListFor(db, setId),
    ...(deps.scoreWitness !== undefined ? { scoreWitness: deps.scoreWitness } : {}),
    ...(deps.seenCaseIds !== undefined ? { seenCaseIds: deps.seenCaseIds } : {}),
    now: deps.now,
  });
}

/** 创建接线：端口全部落在传入的库连接上，服务只构造一次。 */
export function createPromotionWiring(deps: PromotionWiringDeps): PromotionWiring {
  const service = wireRoleEvaluationService(deps);
  return {
    gate: (roleId, scenarioId) => service.promotionGate(roleId, scenarioId),
  };
}
