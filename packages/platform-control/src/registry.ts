/** Approved application releases. Registration is data-only: no application code is imported or run. */
import { createHash } from 'node:crypto';
import { parseClinicalRoleSnapshot } from '@ec-clinical/platform-knowledge';
import {
  GUIDANCE_SNAPSHOT_MISMATCH,
  resolveExecutionPlan,
  type ApplicationRelease,
  type ExecutionPlan,
} from '@ec-clinical/platform-runtime';
import { type AppRecord, type AppReleaseDraft, type AppState, type PlatformStorePort, type StoredAppBody } from './store.js';
import { assertClosedSchema } from './input-schema.js';
import { ISSUE_CATEGORIES } from './api-data/issue-classification.js';

export class PlatformError extends Error {
  constructor(
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}
/** Executor-to-control-plane receipt: the launch was refused before any worker process, runtime
 *  or execution domain could start. This is the ONLY basis on which a dispatch refusal may be
 *  settled as a diagnostic terminal failure instead of the conservative UNKNOWN.
 *
 *  Contract for executors: raise this only from the pre-spawn path (validation/config/credential/
 *  supervisor bind) or from a failed spawn where the OS confirms no process was created. Never
 *  raise it after a process/runtime was created or handed off — an uncertain launch must stay
 *  UNKNOWN. It proves "not started", never exit or cleanup of an existing domain. */
export class WorkerNotStartedError extends PlatformError {
  readonly notStarted = true;
  constructor(code: string, message?: string) {
    super(code, message);
  }
}
export const isWorkerNotStarted = (error: unknown): error is WorkerNotStartedError =>
  error instanceof WorkerNotStartedError && error.notStarted === true;
/** The opposite receipt: the launch MAY have started and the OS cannot prove it did not run.
 *  Such an error must never be downgraded to "not started" — it keeps the conservative UNKNOWN. */
export class WorkerLaunchUncertainError extends PlatformError {
  readonly uncertain = true;
}
export const isWorkerLaunchUncertain = (error: unknown): error is WorkerLaunchUncertainError =>
  error instanceof WorkerLaunchUncertainError && error.uncertain === true;
/** Convert a pre-spawn refusal into the receipt while preserving the diagnostic code, so an
 *  operator sees why nothing ran (e.g. WORKER_RUNNER_MISSING) instead of a generic failure. */
export const asWorkerNotStartedRefusal = (error: unknown): WorkerNotStartedError => {
  if (error instanceof WorkerNotStartedError) return error;
  if (error instanceof WorkerLaunchUncertainError) {
    throw error; // An uncertain launch is never a "not started" receipt.
  }
  if (error instanceof PlatformError) return new WorkerNotStartedError(error.code, error.message);
  return new WorkerNotStartedError(
    'WORKER_LAUNCH_REFUSED',
    error instanceof Error ? error.message.slice(0, 2000) : String(error),
  );
};
export const identifier = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(value)) {
    throw new PlatformError('PLATFORM_IDENTIFIER_INVALID', String(value));
  }
  return value;
};
const digest = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex');
function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`;
  }
  throw new PlatformError('PLATFORM_NON_JSON_VALUE');
}
const text = (value: unknown, max: number, field: string): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new PlatformError('APP_DESCRIPTOR_INVALID', field);
  }
  return value;
};
const stringList = (value: unknown, field: string): string[] | undefined => {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length > 20 ||
    value.some((item) => typeof item !== 'string' || !item.trim() || item.length > 100)
  ) {
    throw new PlatformError('APP_DESCRIPTOR_INVALID', field);
  }
  return [...new Set(value.map((item) => item.trim()))];
};

/** 应用问责三要素（目标 §4.6 场景侧）：业务负责人、能力限制、验收样例，进入 ACTIVE 前缺一不可。 */
export interface AppAccountability {
  /** 业务负责人（岗位 ID 口径）。 */
  businessOwner: string;
  /** 能力限制（该应用能做什么、不能做什么的封闭清单）。 */
  capabilityLimits: string[];
  /** 验收样例（仓库相对路径等可核查的样本指引）。 */
  acceptanceSamples: string[];
}

/** 描述符的场景/问责扩展字段：在 store 的基础描述符上可选声明；封闭校验在 validateDraft。 */
export type ScenarioAwareDescriptor = AppReleaseDraft['descriptor'] & {
  /** 应用声明的默认场景 ID（场景注册表内必须已登记）。 */
  defaultScenario?: string;
  /** REL-01：应用执行所需的封闭角色清单。部署注入岗位字典时缺此项即拒绝登记。 */
  requiredRoles?: string[];
  /** 问责三要素；登记即 ACTIVE，故登记边界就要求齐全。 */
  accountability?: AppAccountability;
};

/** 应用登记的场景侧注入：场景注册表核验 defaultScenario 已登记，提供 get 时同时核验其适用应用，
 *  roleExists 是岗位字典查询（必备角色是否在字典内）。未注入时跳过对应校验。
 *  requireRequiredRoles 打开后（部署在启动层开启），描述符缺 requiredRoles 即拒绝登记；
 *  缺省关闭仅为兼容既有部署与合成夹具，生产装配应显式开启。 */
export interface ApplicationRegistryOptions {
  scenarios?: { has(id: string): boolean; get?(id: string): { apps: readonly string[] } };
  roleExists?: (roleId: string) => boolean;
  requireRequiredRoles?: boolean;
}

/** Declarative result views (E1-5): the descriptor may describe how its findings render. Views
 *  are data — a viewId, a rendering kind, the finding kind they read and explicit columns or
 *  metric declarations. Nothing here lets the platform branch on which application it is. */
function validateResultViews(value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 20) {
    throw new PlatformError('APP_DESCRIPTOR_INVALID', 'resultViews');
  }
  const viewIds = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new PlatformError('APP_DESCRIPTOR_INVALID', 'resultViews entry');
    }
    const view = entry as Record<string, unknown>;
    if (typeof view.viewId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(view.viewId)) {
      throw new PlatformError('APP_DESCRIPTOR_INVALID', 'resultViews.viewId');
    }
    if (viewIds.has(view.viewId)) throw new PlatformError('APP_DESCRIPTOR_INVALID', `duplicate viewId ${view.viewId}`);
    viewIds.add(view.viewId);
    text(view.title, 200, 'resultViews.title');
    if (view.kind !== 'table' && view.kind !== 'metrics') {
      throw new PlatformError('APP_DESCRIPTOR_INVALID', 'resultViews.kind');
    }
    if (typeof view.findingKind !== 'string' || !view.findingKind.trim() || view.findingKind.length > 64) {
      throw new PlatformError('APP_DESCRIPTOR_INVALID', 'resultViews.findingKind');
    }
    const declared = (item: unknown, what: string): Record<string, unknown> => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new PlatformError('APP_DESCRIPTOR_INVALID', what);
      }
      const record = item as Record<string, unknown>;
      if (typeof record.field !== 'string' || !record.field.trim() || record.field.length > 100) {
        throw new PlatformError('APP_DESCRIPTOR_INVALID', `${what}.field`);
      }
      text(record.label, 100, `${what}.label`);
      return record;
    };
    if (view.columns !== undefined) {
      if (!Array.isArray(view.columns) || view.columns.length > 12) {
        throw new PlatformError('APP_DESCRIPTOR_INVALID', 'resultViews.columns');
      }
      for (const column of view.columns) declared(column, 'resultViews.column');
    }
    if (view.metrics !== undefined) {
      if (!Array.isArray(view.metrics) || view.metrics.length > 12) {
        throw new PlatformError('APP_DESCRIPTOR_INVALID', 'resultViews.metrics');
      }
      for (const metric of view.metrics) {
        const record = declared(metric, 'resultViews.metric');
        if (record.stat !== 'count' && record.stat !== 'sum' && record.stat !== 'avg') {
          throw new PlatformError('APP_DESCRIPTOR_INVALID', 'resultViews.metric.stat');
        }
        if (record.unit !== undefined && (typeof record.unit !== 'string' || record.unit.length > 16)) {
          throw new PlatformError('APP_DESCRIPTOR_INVALID', 'resultViews.metric.unit');
        }
      }
    }
    if (view.kind === 'table' && !Array.isArray(view.columns)) {
      throw new PlatformError('APP_DESCRIPTOR_INVALID', 'table view requires columns');
    }
    if (view.kind === 'metrics' && !Array.isArray(view.metrics)) {
      throw new PlatformError('APP_DESCRIPTOR_INVALID', 'metrics view requires metrics');
    }
  }
}

/** 场景/问责扩展字段的封闭校验：defaultScenario 形状、问责三要素齐全（缺一不得进入 ACTIVE）；
 *  注入场景注册表时 defaultScenario 必须已登记，注入岗位字典时必备角色必须在字典内。 */
function validateScenarioDescriptorFields(draft: AppReleaseDraft, options: ApplicationRegistryOptions): void {
  const descriptor: ScenarioAwareDescriptor = draft.descriptor;
  if (descriptor.defaultScenario !== undefined) identifier(descriptor.defaultScenario);
  const accountability = descriptor.accountability;
  if (accountability === undefined) throw new PlatformError('APP_ACCOUNTABILITY_INCOMPLETE', 'accountability 缺失');
  const allowed = ['businessOwner', 'capabilityLimits', 'acceptanceSamples'];
  for (const key of Object.keys(accountability)) {
    if (!allowed.includes(key)) throw new PlatformError('APP_ACCOUNTABILITY_INCOMPLETE', key);
  }
  if (typeof accountability.businessOwner !== 'string' || !accountability.businessOwner.trim() || accountability.businessOwner.length > 100) {
    throw new PlatformError('APP_ACCOUNTABILITY_INCOMPLETE', 'businessOwner');
  }
  for (const key of ['capabilityLimits', 'acceptanceSamples'] as const) {
    const list = accountability[key];
    if (!Array.isArray(list) || list.length === 0 || list.length > 20
      || list.some((item) => typeof item !== 'string' || !item.trim() || item.length > 200)) {
      throw new PlatformError('APP_ACCOUNTABILITY_INCOMPLETE', key);
    }
  }
  if (options.scenarios && descriptor.defaultScenario !== undefined) {
    const id = descriptor.defaultScenario;
    if (!options.scenarios.has(id) || (options.scenarios.get && !options.scenarios.get(id).apps.includes(descriptor.appId))) {
      throw new PlatformError('APP_SCENARIO_UNKNOWN', id);
    }
  }
  // REL-01：requiredRoles 是封闭清单——缺项只在部署注入岗位字典（roleExists）且启动层显式开启
  // 强制时拒绝；未注入字典的单机/测试兼容路径按 [] 处理，不因缺项判死既有应用。有项则逐项校验形状，
  // 字典在时还须每项都已登记。
  if (descriptor.requiredRoles === undefined) {
    if (options.requireRequiredRoles === true && options.roleExists !== undefined) {
      throw new PlatformError('APP_REQUIRED_ROLES_MISSING', 'requiredRoles');
    }
  } else {
    if (!Array.isArray(descriptor.requiredRoles) || descriptor.requiredRoles.length === 0 || descriptor.requiredRoles.length > 50) {
      throw new PlatformError('APP_REQUIRED_ROLES_INVALID', 'requiredRoles');
    }
    const seenRoles = new Set<string>();
    for (const roleId of descriptor.requiredRoles) {
      identifier(roleId);
      if (seenRoles.has(roleId)) throw new PlatformError('APP_REQUIRED_ROLES_INVALID', `duplicate ${roleId}`);
      seenRoles.add(roleId);
      if (options.roleExists !== undefined && !options.roleExists(roleId)) {
        throw new PlatformError('APP_ROLE_UNKNOWN', roleId);
      }
    }
  }
  if (options.roleExists && draft.clinicalRoles !== undefined) {
    for (const requirement of draft.clinicalRoles.requirements) {
      if (!options.roleExists(requirement.id)) throw new PlatformError('APP_ROLE_UNKNOWN', requirement.id);
    }
  }
}

function validateDraft(draft: AppReleaseDraft, options: ApplicationRegistryOptions = {}): void {  if (!draft || typeof draft !== 'object') throw new PlatformError('APP_RELEASE_INVALID');
  const descriptor = draft.descriptor;
  if (!descriptor || typeof descriptor !== 'object') throw new PlatformError('APP_DESCRIPTOR_INVALID');
  identifier(descriptor.appId);
  identifier(descriptor.version);
  text(descriptor.displayName, 200, 'displayName');
  text(descriptor.description, 4000, 'description');
  stringList(descriptor.listingTypes, 'listingTypes');
  stringList(descriptor.materialRoles, 'materialRoles');
  stringList(descriptor.resultTypes, 'resultTypes');
  validateResultViews(descriptor.resultViews);
  if (descriptor.knowledgePluginId !== undefined) identifier(descriptor.knowledgePluginId);
  validateScenarioDescriptorFields(draft, options);
  // Input-schema contract envelope (R1/W1): JSON object only, bounded canonical size, and the
  // body must stay inside the declared closed subset (assertClosedSchema) so no keyword is ever
  // silently ignored. Submitted values are enforced at the Run freeze entry (input-schema.ts).
  // A version without a schema body is dangling and invalid.
  if (descriptor.inputSchema !== undefined) {
    if (descriptor.inputSchema === null || typeof descriptor.inputSchema !== 'object' || Array.isArray(descriptor.inputSchema)) {
      throw new PlatformError('APP_DESCRIPTOR_INVALID', 'inputSchema');
    }
    if (canonical(descriptor.inputSchema).length > 65536) {
      throw new PlatformError('APP_DESCRIPTOR_INVALID', 'inputSchema size');
    }
    assertClosedSchema(descriptor.inputSchema);
  }
  if (descriptor.inputSchemaVersion !== undefined) {
    if (descriptor.inputSchema === undefined) throw new PlatformError('APP_DESCRIPTOR_INVALID', 'inputSchemaVersion requires inputSchema');
    identifier(descriptor.inputSchemaVersion);
  }
  validateProvenance(draft.provenance);
  // 临床角色快照与 inputSchema 同等对待：登记边界就做闭式校验与摘要复算，畸形快照
  // 在这里拒绝，而不是等到派发时在 workerPrompt 里以 TypeError 崩溃（2026-12-07 收口）。
  if (draft.clinicalRoles !== undefined) {
    try {
      parseClinicalRoleSnapshot(draft.clinicalRoles);
    } catch (error) {
      throw new PlatformError(
        'APP_RELEASE_CLINICAL_ROLES_INVALID',
        error instanceof Error ? error.message.slice(0, 200) : 'UNKNOWN',
      );
    }
  }
  if (!Array.isArray(draft.requiredCapabilities) || draft.requiredCapabilities.length === 0) {
    throw new PlatformError('APP_RELEASE_CAPABILITIES_REQUIRED');
  }
  if (!Array.isArray(draft.providers) || draft.providers.length === 0) {
    throw new PlatformError('APP_RELEASE_PROVIDERS_REQUIRED');
  }
  validateIssueDeclarations(descriptor);
}

/** 问题业务键与问题类别声明的形状校验：只校验形状，不拒绝未知键。业务键是台账分组的字段名，
 *  故每项去空白后必须非空、内部不含空白字符；类别值必须落在四类之内。 */
function validateIssueDeclarations(descriptor: AppReleaseDraft['descriptor']): void {
  if (descriptor.issueBusinessKeys !== undefined) {
    const keys = descriptor.issueBusinessKeys;
    if (!Array.isArray(keys)
      || keys.some((key) => typeof key !== 'string' || !key.trim() || /\s/.test(key.trim()))) {
      throw new PlatformError('APP_ISSUE_BUSINESS_KEYS_INVALID', 'issueBusinessKeys');
    }
  }
  if (descriptor.issueCategories !== undefined) {
    const categories: unknown = descriptor.issueCategories;
    if (categories === null || typeof categories !== 'object' || Array.isArray(categories)) {
      throw new PlatformError('APP_ISSUE_CATEGORIES_INVALID', 'issueCategories');
    }
    for (const [kind, category] of Object.entries(categories as Record<string, unknown>)) {
      if (!kind.trim() || typeof category !== 'string'
        || !(ISSUE_CATEGORIES as readonly string[]).includes(category)) {
        throw new PlatformError('APP_ISSUE_CATEGORIES_INVALID', kind);
      }
    }
  }
}

/** Provenance is digest-only build metadata; it never carries credentials or arbitrary URLs. */
function validateProvenance(value: unknown): void {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('APP_PROVENANCE_INVALID');
  }
  const provenance = value as Record<string, unknown>;
  const allowed = ['sourceRevision', 'builder', 'builtAt', 'sbomDigest', 'dependenciesDigest'];
  for (const key of Object.keys(provenance)) {
    if (!allowed.includes(key)) throw new PlatformError('APP_PROVENANCE_INVALID', key);
  }
  for (const key of ['sourceRevision', 'builder'] as const) {
    const item = provenance[key];
    if (item !== undefined && (typeof item !== 'string' || !item.trim() || item.length > 200)) {
      throw new PlatformError('APP_PROVENANCE_INVALID', key);
    }
  }
  if (provenance.builtAt !== undefined) {
    if (typeof provenance.builtAt !== 'string' || Number.isNaN(Date.parse(provenance.builtAt))) {
      throw new PlatformError('APP_PROVENANCE_INVALID', 'builtAt');
    }
  }
  for (const key of ['sbomDigest', 'dependenciesDigest'] as const) {
    const item = provenance[key];
    if (item !== undefined && (typeof item !== 'string' || !/^[a-f0-9]{64}$/.test(item))) {
      throw new PlatformError('APP_PROVENANCE_INVALID', key);
    }
  }
}

/** Release-envelope formula (R1): bind descriptor + planDigest (+ declared build provenance)
 *  into the releaseDigest that approvals bind. The formula itself is stable; what moves is the
 *  planDigest input — contract v2 plans embed descriptor and contract facts, so any controlled
 *  declaration change yields a new releaseDigest and the old approval no longer matches. */
export function releaseDigestOf(draft: AppReleaseDraft, planDigest: string): string {
  return draft.provenance
    ? digest({ descriptor: draft.descriptor, planDigest, provenance: draft.provenance })
    : digest({ descriptor: draft.descriptor, planDigest });
}

/** Project a validated draft onto the plan resolver's release view. Contract '3' (default)
 *  carries release identity facts like v2 but marks the environment independent: the runtime
 *  bundle digest stays a required, recorded field on the release and plan while no longer
 *  entering planDigest — rebuilding one plugin never voids unrelated app approvals, and the
 *  per-plugin installed-artifact verification at dispatch remains the byte gate. Contract '2'
 *  keeps the v2 formula (environment digest inside planDigest) for explicit use and stored
 *  record re-verification. Contract '1' omits identity entirely and reproduces the legacy
 *  release view, used only to re-verify records created before contract v2 in their original
 *  format; old records are never rewritten into a newer contract. */
export function releaseOf(draft: AppReleaseDraft, contractVersion: '1' | '2' | '3' = '3'): ApplicationRelease {
  const base = {
    appId: draft.descriptor.appId,
    version: draft.descriptor.version,
    requiredCapabilities: draft.requiredCapabilities,
    providers: draft.providers,
    runtimeBundleDigest: draft.runtimeBundleDigest,
  };
  if (contractVersion === '1') return base;
  const descriptor = draft.descriptor;
  return {
    ...base,
    identity: {
      descriptorDigest: digest(descriptor),
      ...(contractVersion === '3' ? { environmentIndependent: true as const } : {}),
      ...(descriptor.inputSchema !== undefined
        ? { input: { version: descriptor.inputSchemaVersion ?? '1', digest: digest(descriptor.inputSchema) } }
        : {}),
      ...(descriptor.materialRoles?.length
        ? { roles: { version: '1', digest: digest(descriptor.materialRoles) } }
        : {}),
      ...(draft.clinicalRoles !== undefined ? { clinicalRoles: draft.clinicalRoles } : {}),
      ...(descriptor.resultViews?.length
        ? { view: { version: '1', digest: digest(descriptor.resultViews) } }
        : {}),
    },
  };
}

/** EL-07/J4（CR01）：直接比对 release 身份快照与 plan 详细快照；返回差异描述（一致返回 undefined）。
 *  不使用无 manifest 的 verifyGuidanceChain，也不把 release 伪装成 manifest 跳。 */
export function diffClinicalRoleSnapshots(
  releaseSnapshot: NonNullable<ApplicationRelease['identity']>['clinicalRoles'],
  planSnapshot: ExecutionPlan['clinicalRoles'],
): string | undefined {
  if (releaseSnapshot === undefined || planSnapshot === undefined) return '快照缺失';
  if (canonical(releaseSnapshot) === canonical(planSnapshot)) return undefined;
  const planRoles = new Map((planSnapshot.roles ?? []).map((role) => [`${role.id}@${role.version}`, role]));
  const differing = (releaseSnapshot.roles ?? []).find((role) => {
    const other = planRoles.get(`${role.id}@${role.version}`);
    return other === undefined || canonical(other) !== canonical(role);
  });
  return differing ? `ROLE_CHANGED ${differing.id}@${differing.version}` : 'ROLE_CHANGED requirements/摘要';
}

export class ApplicationRegistry {
  constructor(
    private readonly store: PlatformStorePort,
    private readonly scenarioOptions: ApplicationRegistryOptions = {},
  ) {}

  register(draft: AppReleaseDraft, actor: string): AppRecord {
    validateDraft(draft, this.scenarioOptions);
    const release = releaseOf(draft);
    let plan: ExecutionPlan;
    try {
      plan = resolveExecutionPlan(release);
    } catch (error) {
      if (error instanceof Error && 'code' in error) {
        throw new PlatformError('APP_RELEASE_PLAN_INVALID', `${String(error.code)}: ${error.message}`);
      }
      throw error;
    }
    // EL-07/J3 注册身份：validateDraft 已独立复算快照内容摘要；这里再核对注册身份与计划携带同一份
    // 完整快照（不信任声明摘要本身，复核计划快照内容摘要），漂移或缺失即拒绝。
    if (draft.clinicalRoles !== undefined) {
      if (release.identity?.clinicalRoles === undefined || plan.clinicalRoles === undefined) {
        throw new PlatformError(GUIDANCE_SNAPSHOT_MISMATCH, `${draft.descriptor.appId}: 注册身份或计划缺少 clinicalRoles 快照`);
      }
      try {
        parseClinicalRoleSnapshot(plan.clinicalRoles);
      } catch (error) {
        throw new PlatformError(
          GUIDANCE_SNAPSHOT_MISMATCH,
          `${draft.descriptor.appId}: 计划快照摘要/结构非法 (${error instanceof Error ? error.message.slice(0, 120) : 'UNKNOWN'})`,
        );
      }
      // EL-07/J4（CR01）：直接比对真实 release 身份快照与 plan 详细快照（版本/摘要/逐角色全部字段/
      // requirements），不借 release 伪造 manifest 跳去调 verifyGuidanceChain（无 manifest 时不比较角色）。
      const snapshotDifference = diffClinicalRoleSnapshots(release.identity.clinicalRoles, plan.clinicalRoles);
      if (snapshotDifference !== undefined) {
        throw new PlatformError(GUIDANCE_SNAPSHOT_MISMATCH, `${draft.descriptor.appId}: planRoles:${snapshotDifference}`);
      }
    } else if (plan.clinicalRoles !== undefined || release.identity?.clinicalRoles !== undefined) {
      throw new PlatformError(GUIDANCE_SNAPSHOT_MISMATCH, `${draft.descriptor.appId}: 计划/身份出现未登记的 clinicalRoles 快照`);
    }
    const releaseDigest = releaseDigestOf(draft, plan.planDigest);
    const appId = draft.descriptor.appId;
    const appVersion = draft.descriptor.version;
    return this.store.transaction(() => {
      const existing = this.store.appGet(appId, appVersion);
      if (existing) {
        if (existing.state === 'REVOKED') throw new PlatformError('APP_RELEASE_REVOKED', `${appId}@${appVersion}`);
        if (existing.releaseDigest === releaseDigest) return existing;
        // Contract migration (v1/v2 → v3): the plan formula changed (the environment digest left
        // planDigest), so the same approval content re-declared under v3 yields a different
        // releaseDigest at the SAME version. When descriptor, requiredCapabilities and providers
        // are byte-identical, migrate the stored record to the incoming contract with audit;
        // any other digest change at an unchanged version stays a hard conflict (内容变更必须升版本).
        const sameApprovalContent =
          canonical(existing.draft.descriptor) === canonical(draft.descriptor) &&
          canonical(existing.draft.requiredCapabilities) === canonical(draft.requiredCapabilities) &&
          canonical(existing.draft.providers) === canonical(draft.providers) &&
          canonical(existing.draft.clinicalRoles ?? null) === canonical(draft.clinicalRoles ?? null);
        if (sameApprovalContent) {
          const migrated: AppRecord = {
            ...existing,
            draft,
            plan,
            releaseDigest,
          };
          this.store.appReplaceEnvelope(migrated);
          this.store.audit(actor, 'APP_RELEASE_CONTRACT_MIGRATED', `${appId}@${appVersion}`, {
            fromDigest: existing.releaseDigest,
            toDigest: releaseDigest,
            fromContract: existing.plan.planContractVersion ?? '1',
            toContract: plan.planContractVersion ?? '1',
          });
          return migrated;
        }
        throw new PlatformError('APP_RELEASE_CONFLICT', `${appId}@${appVersion}`);
      }
      const body: StoredAppBody = { draft, plan, releaseDigest };
      const record: AppRecord = {
        ...body,
        appId,
        appVersion,
        state: 'ACTIVE',
        createdAt: new Date().toISOString(),
        registeredBy: actor,
      };
      this.store.appInsert(record);
      this.store.audit(actor, 'APP_RELEASE_REGISTERED', `${appId}@${appVersion}`, {
        releaseDigest,
        planDigest: plan.planDigest,
        capabilities: plan.capabilities.map((capability) => `${capability.capabilityId}@${capability.version}`),
      });
      return record;
    });
  }

  get(appId: string, appVersion?: string): AppRecord {
    identifier(appId);
    if (appVersion !== undefined) identifier(appVersion);
    const record = this.store.appGet(appId, appVersion);
    if (!record) throw new PlatformError('APP_NOT_FOUND', appVersion ? `${appId}@${appVersion}` : appId);
    // Envelope verification (R1): recompute the plan and release digests from the stored draft in
    // the record's own contract format — legacy records re-verify as v1, v2 records as v2, v3
    // records as v3; records are never rewritten into a newer contract.
    const storedContract = record.plan.planContractVersion ?? '1';
    const expectedPlan = resolveExecutionPlan(releaseOf(record.draft, storedContract));
    const expectedReleaseDigest = releaseDigestOf(record.draft, expectedPlan.planDigest);
    if (
      expectedPlan.planDigest !== record.plan.planDigest ||
      canonical(expectedPlan) !== canonical(record.plan) ||
      expectedReleaseDigest !== record.releaseDigest
    ) {
      throw new PlatformError('APP_RECORD_CHANGED', `${appId}@${appVersion}`);
    }
    return record;
  }

  active(appId: string, appVersion: string): AppRecord {
    const record = this.get(appId, appVersion);
    if (record.state !== 'ACTIVE') throw new PlatformError('APP_RELEASE_NOT_ACTIVE', `${appId}@${appVersion}`);
    return record;
  }

  list(state?: AppState): AppRecord[] {
    if (state !== undefined && state !== 'ACTIVE' && state !== 'REVOKED') {
      throw new PlatformError('APP_STATE_INVALID', String(state));
    }
    return this.store.appList(state);
  }

  revoke(appId: string, appVersion: string, reason: string, actor: string): AppRecord {
    identifier(appId);
    identifier(appVersion);
    const trimmed = text(reason, 2000, 'reason');
    return this.store.transaction(() => {
      const record = this.get(appId, appVersion);
      if (record.state === 'REVOKED') return record;
      const revokedAt = new Date().toISOString();
      this.store.appRevoke(appId, appVersion, trimmed, revokedAt);
      this.store.audit(actor, 'APP_RELEASE_REVOKED', `${appId}@${appVersion}`, { reason: trimmed });
      return { ...record, state: 'REVOKED', revokedAt, revokeReason: trimmed };
    });
  }
}
