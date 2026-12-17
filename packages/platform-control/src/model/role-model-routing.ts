/** 角色级模型路由（MDL-02）：场景可为复核角色指定与生产者不同的模型族，复核角色默认异族。
 *
 *  两张入参分开：catalogue 是「角色 → 候选模型」的配置（管理员配路由），本模块按角色取选定
 *  模型与模型族（员工选模型是另一类操作，不在这里）。复核角色的模型族必须与写作角色不同，
 *  否则抛 MODEL_REVIEW_SAME_FAMILY；没有显式指定复核模型时由 routeForReviewer 标「同族审阅」，
 *  不静默当成异族。纯函数，不读库、不读时钟。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';

/** 目录里的一个模型条目：模型标识与它所属的模型族。 */
export interface ModelCatalogueEntry {
  modelId: string;
  family: string;
}

/** 角色级路由配置：每个角色给候选模型清单；第一个是默认选用的模型。 */
export interface RoleModelCatalogue {
  byRole: Record<string, ModelCatalogueEntry[]>;
}

/** 路由结果：选定模型与它的族；explicit=false 表示目录没给该角色模型，走了兜底。 */
export interface RoleModelRoute {
  modelId: string;
  family: string;
  explicit: boolean;
}

/** 复核路由结果：在普通路由上加同族标记，供审计区分「异族复核」与「同族审阅」。 */
export interface ReviewerRoute extends RoleModelRoute {
  /** true 表示复核模型与写作模型同族，需求要求默认异族，这种情况必须显式记录。 */
  sameFamilyReview: boolean;
}

/** 从目录里按角色取第一个候选；角色未配置或候选为空时抛 MODEL_ROUTE_UNCONFIGURED，
 *  不拿别的角色的模型顶替（顶替会把异族约束静默破坏）。 */
export function routeForRole(roleId: string, catalogue: RoleModelCatalogue): RoleModelRoute {
  const entries = catalogue.byRole[roleId];
  const chosen = entries?.[0];
  if (chosen === undefined) throw new PlatformError('MODEL_ROUTE_UNCONFIGURED', `角色未配置模型：${roleId}`);
  return { modelId: chosen.modelId, family: chosen.family, explicit: true };
}

/** 复核异族断言：复核模型的族必须与写作模型的族不同，否则抛 MODEL_REVIEW_SAME_FAMILY。
 *  两侧任一为空（空模型标识或空族）按无法确认异族处理，同样拒绝。 */
export function assertCrossFamily(reviewerModel: ModelCatalogueEntry, writerModel: ModelCatalogueEntry): void {
  if (!reviewerModel.family || !writerModel.family) {
    throw new PlatformError('MODEL_REVIEW_FAMILY_UNKNOWN', '复核或写作模型缺少族信息，无法确认异族');
  }
  if (reviewerModel.family === writerModel.family) {
    throw new PlatformError(
      'MODEL_REVIEW_SAME_FAMILY',
      `复核模型 ${reviewerModel.modelId} 与写作模型 ${writerModel.modelId} 同族：${reviewerModel.family}`,
    );
  }
}

/** 为复核角色定路由：目录里显式配了复核模型就与写作模型做异族断言并通过；没配就退回写作模型
 *  的族并把 sameFamilyReview 标 true（记录在案，不伪装成异族）。 */
export function routeForReviewer(
  reviewerRoleId: string,
  writerRoute: RoleModelRoute,
  catalogue: RoleModelCatalogue,
): ReviewerRoute {
  const entries = catalogue.byRole[reviewerRoleId];
  const chosen = entries?.[0];
  if (chosen === undefined) {
    return {
      modelId: writerRoute.modelId,
      family: writerRoute.family,
      explicit: false,
      sameFamilyReview: true,
    };
  }
  assertCrossFamily(chosen, { modelId: writerRoute.modelId, family: writerRoute.family });
  return { modelId: chosen.modelId, family: chosen.family, explicit: true, sameFamilyReview: false };
}

/** 写入一条角色路由（按 role_id 覆盖）；调用方自带事务。副作用：写一行。 */
export function roleModelRoutingUpsert(
  db: PgConnection,
  input: { roleId: string; modelId: string; family: string; updatedAt: string },
): void {
  db.prepare(
    `INSERT INTO role_model_routing(role_id, model_id, family, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(role_id) DO UPDATE SET model_id=excluded.model_id, family=excluded.family, updated_at=excluded.updated_at`,
  ).run(input.roleId, input.modelId, input.family, input.updatedAt);
}

/** 读出全部角色路由，按 role_id 排序；空表返回空数组。 */
export function roleModelRoutingList(db: PgConnection): Array<{ roleId: string; modelId: string; family: string; updatedAt: string }> {
  const rows = db.prepare('SELECT role_id, model_id, family, updated_at FROM role_model_routing ORDER BY role_id').all() as Array<
    Record<string, unknown>
  >;
  return rows.map((row) => ({
    roleId: String(row.role_id),
    modelId: String(row.model_id),
    family: String(row.family),
    updatedAt: String(row.updated_at),
  }));
}
