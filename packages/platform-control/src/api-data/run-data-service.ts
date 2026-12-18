import { executionRoleOf } from '../execution-role.js';
/** 控制面工作台运行数据服务（E5–E9 五个端点）。
 *
 * 只依赖注入的最小读口，不持 PlatformControlService；每个端点一个短方法，带一行契约注释。
 * http.ts 与 service.ts 的接线由后续任务完成。
 */
import { PlatformError } from '../registry.js';
import type { Principal } from '../policy.js';
import type { RunFinding } from '../service.js';
import type { ModelCatalogRecord } from '../models.js';
import type { RunRecord, WorkRecord, ModelHealthRecord } from '../store.js';
import type { KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import type { KnowledgePrincipal } from '@ec-clinical/platform-knowledge/identity-scope';
import { coverageMatrixInputOf, type CoverageFact } from './coverage-matrix-input.js';
import { projectProfileInputOf, type RetrievalProfile } from './project-profile-input.js';
import { issuesOfRun, type IssueAnswerRecord, type WorkbenchIssue } from './issues.js';
import { knowledgeCitationsResponse, type RunCitationFact } from './knowledge-citation-input.js';
import { modelRouteFactsOf } from './model-route-facts.js';
import { runScenarioOf } from '../scenarios/scenario-match.js';

/** 运行数据服务的最小依赖：鉴权、运行/工作读口、知识访问面与主体转换、模型目录/健康读口。 */
export interface RunDataDeps {
  authorize(principal: Principal, action: 'run.read' | 'work.read', scope?: unknown): void;
  getRun(runId: string, principal: Principal): RunRecord;
  getWork(workId: string, principal: Principal): WorkRecord;
  knowledgeAccess(): KnowledgeAccess;
  toKnowledgePrincipal(principal: Principal): KnowledgePrincipal;
  findings(runId: string): RunFinding[];
  runsForWork(workId: string): { items: readonly RunRecord[] };
  modelCatalogGet(): ModelCatalogRecord | undefined;
  modelHealthGet(selectionId: string): ModelHealthRecord | undefined;
  /** 可选：某 Run 下按 finding_key 聚合的回答历史；缺省按无回答处理。 */
  findingAnswersOf?(runId: string): Readonly<Record<string, readonly IssueAnswerRecord[]>>;
  /** 可选：应用登记里声明的 kind → 类别映射；缺省按全部未声明处理。 */
  declaredIssueCategoriesOf?(appId: string): Readonly<Record<string, string>>;
  /** 可选：工作的创建人，用于澄清与业务复核类的默认负责人；缺省不编造负责人。 */
  workCreatedByOf?(workId: string): string | null;
}

/** 知识侧「项目没有可用档案」的判定：错误对象带 code 时按 code 判断（两个知识实现各有自己的
 *  错误类，透传时不能 instanceof 任一实现）；没有 code 的老路径保留 message 精确匹配。 */
const isKnowledgeNotFound = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') return code === 'KNOWLEDGE_PROJECT_PROFILE_NOT_FOUND';
  return error instanceof Error && error.message === 'KNOWLEDGE_PROJECT_PROFILE_NOT_FOUND';
};

// 与人工纠正及战绩保持同一岗位归属，冲突或多岗位不推断。
const roleIdOfRun = (run: RunRecord): string | undefined => {
  const role = executionRoleOf(run);
  return role.kind === 'bound' ? role.roleId : undefined;
};

/** 该 Run 的问题项：Run 没有归属 Work（workId 为 null）时无法给出绑定对象，跳过不猜。
 *  issuesOfRun 要求 workId 必填，所以这里只能整条跳过。
 *  回答、类别声明与工作创建人来自三个可选提供方；端口缺失时退回无回答、全部未声明、不编造负责人。 */
const issueItemsOfRun = (
  deps: RunDataDeps,
  run: RunRecord,
  findings: readonly RunFinding[],
  workCreatedBy?: string | null,
): WorkbenchIssue[] => (run.workId === null
  ? []
  : issuesOfRun({
    runId: run.runId,
    workId: run.workId,
    revision: run.snapshot.revision,
    findings,
    ...(deps.findingAnswersOf !== undefined ? { answers: deps.findingAnswersOf(run.runId) } : {}),
    ...(deps.declaredIssueCategoriesOf !== undefined
      ? { declaredCategories: deps.declaredIssueCategoriesOf(run.appId) }
      : {}),
    owner: { workCreatedBy: workCreatedBy ?? deps.workCreatedByOf?.(run.workId) ?? null },
  }));

/** 工作台运行数据服务：五个端点，全部读取、无副作用。 */
export class RunDataService {
  constructor(private readonly deps: RunDataDeps) {}

  /** E5 GET /api/coverage-matrix：authorize work.read → knowledge coverageFacts → 矩阵入参；读口缺成员时返回空事实，不抛错。
   *  覆盖矩阵是全局事实（不含单个项目范围），所以这里的 work.read 不带 projectId。 */
  async coverageMatrix(principal: Principal): Promise<ReturnType<typeof coverageMatrixInputOf>> {
    this.deps.authorize(principal, 'work.read');
    const access = this.deps.knowledgeAccess();
    let facts: CoverageFact[] = [];
    let skipped = 0;
    // 必须经实例调用：coverageFacts 是类的原型方法，内部走 this.call(...)；
    // 解构出来单独调用会丢 this 并以 TypeError 落 500（不是可映射的知识错误码）。
    if (access.coverageFacts !== undefined) {
      const result = await access.coverageFacts(this.deps.toKnowledgePrincipal(principal));
      facts = result.facts;
      skipped = result.skipped;
    }
    return coverageMatrixInputOf({ facts, skipped });
  }

  /** E6 GET /api/projects/:id/profile：authorize work.read → knowledge projectProfile → 档案入参；缺成员或 KNOWLEDGE_PROJECT_PROFILE_NOT_FOUND 按无档案处理，其余错误透传。 */
  async projectProfile(principal: Principal, projectId: string): Promise<ReturnType<typeof projectProfileInputOf>> {
    // 与 service.getWork 同口径：带 projectId 让项目白名单生效（policy 只在 resource.projectId 存在时查）。
    this.deps.authorize(principal, 'work.read', { projectId });
    const access = this.deps.knowledgeAccess();
    let profile: RetrievalProfile | undefined;
    // 同上：projectProfile 是原型方法，必须经实例调用，解构后调用会丢 this 抛 TypeError。
    if (access.projectProfile !== undefined) {
      try {
        profile = await access.projectProfile(projectId);
      } catch (error) {
        if (!isKnowledgeNotFound(error)) throw error;
      }
    }
    return projectProfileInputOf(projectId, profile);
  }

  /** E7 GET /api/issues?workId=&runId=&roleId=&scenarioId=：runId 优先，authorize run.read → getRun → findings → 问题项；
   *  workId → authorize work.read → getWork → 该工作全部运行逐个映射；两者缺省抛 ISSUE_FILTER_REQUIRED。
   *  roleId 可选：按运行事实的角色（队形步骤身份，其次 Run 冻结的临床角色）过滤，不传时返回全部；
   *  scenarioId 可选：按 Run 冻结的场景事实（ORC-09，run.scenario.id）过滤；未冻结场景的运行不匹
   *  配任何具体场景，按场景过滤时被排除。角色或场景不匹配的运行不产出问题项。
   *  回答、类别声明与工作创建人由三个可选提供方补入，端口缺失时退回无回答、全部未声明。
   *  返回 { items }。 */
  issues(
    principal: Principal,
    filter: { workId?: string; runId?: string; roleId?: string; scenarioId?: string },
  ): { items: WorkbenchIssue[] } {
    const matches = (run: RunRecord): boolean =>
      (filter.roleId === undefined || roleIdOfRun(run) === filter.roleId)
      && (filter.scenarioId === undefined || runScenarioOf(run)?.id === filter.scenarioId);
    if (filter.runId !== undefined) {
      this.deps.authorize(principal, 'run.read');
      const run = this.deps.getRun(filter.runId, principal);
      if (!matches(run)) return { items: [] };
      const findings = this.deps.findings(run.runId);
      return {
        items: issueItemsOfRun(this.deps, run, findings),
      };
    }
    if (filter.workId !== undefined) {
      this.deps.authorize(principal, 'work.read');
      const work = this.deps.getWork(filter.workId, principal);
      const items: WorkbenchIssue[] = [];
      for (const run of this.deps.runsForWork(work.workId).items) {
        if (!matches(run)) continue;
        items.push(...issueItemsOfRun(this.deps, run, this.deps.findings(run.runId), work.createdBy));
      }
      return { items };
    }
    throw new PlatformError('ISSUE_FILTER_REQUIRED');
  }

  /** E8 GET /api/runs/:id/knowledge-citations：authorize run.read → getRun → runCitationFacts → 引用响应；缺成员返回空项，不抛错。 */
  async knowledgeCitations(principal: Principal, runId: string): Promise<ReturnType<typeof knowledgeCitationsResponse>> {
    this.deps.authorize(principal, 'run.read');
    const run = this.deps.getRun(runId, principal);
    for (const key of ['orgId', 'region'] as const) {
      if (run.knowledge?.[key] !== undefined && run.knowledge[key] !== (principal[key] ?? 'default')) {
        throw new PlatformError('KNOWLEDGE_SCOPE_ESCALATION');
      }
    }
    const access = this.deps.knowledgeAccess();
    let facts: RunCitationFact[] = [];
    // 同上：runCitationFacts 是原型方法，必须经实例调用，解构后调用会丢 this 抛 TypeError。
    if (access.runCitationFacts !== undefined) {
      facts = await access.runCitationFacts(runId, this.deps.toKnowledgePrincipal(principal));
      if (run.knowledge?.snapshotDigest) {
        facts = facts.filter((fact) => fact.snapshotDigest === run.knowledge?.snapshotDigest);
      }
    }
    return knowledgeCitationsResponse(facts);
  }

  /** E9 GET /api/runs/:id/model-route：authorize run.read → getRun → 目录/健康 → 路由事实。 */
  modelRoute(principal: Principal, runId: string): ReturnType<typeof modelRouteFactsOf> {
    this.deps.authorize(principal, 'run.read');
    const run = this.deps.getRun(runId, principal);
    const model = run.model;
    const catalog = this.deps.modelCatalogGet();
    const selectionId = model?.selectionId;
    const health = selectionId !== undefined ? this.deps.modelHealthGet(selectionId) : undefined;
    return modelRouteFactsOf({ model, catalog, health });
  }
}

export function createRunDataService(deps: RunDataDeps): RunDataService {
  return new RunDataService(deps);
}
