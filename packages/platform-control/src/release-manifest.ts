/** The single manifest → release-draft conversion (R1/W1). `scripts/workbench-deployment.cjs`
 *  (release assembly) and `scripts/verify-applications.mjs` (registration gate) must both call
 *  THIS implementation: neither script picks descriptor fields on its own. Business manifests
 *  provide the declarations; this module is common logic and imports no business package.
 *
 *  Version axes are independent (R1): appVersion and pluginVersion come from package.json,
 *  capabilityVersion must be declared by application.json (`capabilityVersion`) — the
 *  conversion never substitutes one version for another, and returns the explicit mapping. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative } from 'node:path';
import { createClinicalRoleSnapshot, parseClinicalRoleSnapshot, parseKnowledgeManifest, type ClinicalRoleManifestInput } from '@ec-clinical/platform-knowledge';
import {
  GUIDANCE_SNAPSHOT_MISMATCH,
  computeGuidanceDigest,
  guidanceStrictEnabled,
  verifyGuidanceChain,
  type GuidanceDifference,
  type GuidanceHopName,
} from '@ec-clinical/platform-runtime';
import { PlatformError, identifier } from './registry.js';
import type { AppReleaseDraft } from './store.js';

export function readClinicalRoleManifests(packageRoots: readonly string[]): ClinicalRoleManifestInput[] {
  return packageRoots.flatMap((root) => {
    const manifestPath = join(root, 'knowledge', 'manifest.json');
    if (!existsSync(manifestPath)) return [];
    const value = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (value?.clinicalRoles === undefined && value?.clinicalRoleRequirements === undefined) return [];
    const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    return [{ manifest: parseKnowledgeManifest(value), pluginVersion: identifier(version) }];
  });
}

/** 部署装配合同守卫：只要任一已安装包声明了临床角色或角色需求，每个应用发布草稿就必须携带
 *  与门禁同一来源的角色快照。缺失即拒绝——角色快照在装配层丢失曾使角色编排整条链路
 *  （plan.clinicalRoles → worker 选角注入）静默失效（2026-12-07 缺陷），此守卫确保该缺陷
 *  以装配失败而非静默降级的形式暴露。 */
export function assertClinicalRolesAssembled(
  drafts: readonly AppReleaseDraft[],
  roleManifests: readonly ClinicalRoleManifestInput[],
): void {
  if (!roleManifests.length) return;
  const missing = drafts
    .filter((draft) => draft.clinicalRoles === undefined)
    .map((draft) => draft.descriptor.appId);
  if (missing.length) {
    throw new PlatformError('DEPLOYMENT_CLINICAL_ROLES_MISSING', missing.join(', '));
  }
  // J3：草稿快照必须与受信包 manifest 重算出的角色逐项一致，且自身摘要可独立复算；
  // 任一漂移或畸形都在装配期以 GUIDANCE_SNAPSHOT_MISMATCH 拒绝，不以同值自比放行。
  const expectedSnapshot = createClinicalRoleSnapshot(roleManifests);
  const expectedRoles = expectedSnapshot.roles.map(({ id, version, guidance }) => ({ roleId: id, version, guidance }));
  for (const draft of drafts) {
    try {
      parseClinicalRoleSnapshot(draft.clinicalRoles);
    } catch (error) {
      throw new PlatformError(GUIDANCE_SNAPSHOT_MISMATCH, `${draft.descriptor.appId}: 快照摘要/结构非法 (${error instanceof Error ? error.message.slice(0, 120) : 'UNKNOWN'})`);
    }
    const check = verifyGuidanceChain({
      manifest: expectedRoles,
      releaseRoles: draft.clinicalRoles,
      strict: false,
      env: {},
    });
    const differences = check.differences.filter((item) => item.atHop === 'releaseRoles' || item.atHop === 'manifest');
    if (differences.length > 0) {
      const first = differences[0];
      throw new PlatformError(GUIDANCE_SNAPSHOT_MISMATCH, `${draft.descriptor.appId}: ${first.atHop}:${first.reason} ${first.message}`);
    }
  }
}

/** 受信包内 manifest 来源声明：记录部署期从磁盘读到的包根、身份与原始字节摘要。
 *  后续跳只用它重新读盘复算，不把 release 文件自报的路径/摘要当作信任根。 */
export interface TrustedManifestSource {
  root: string;
  pluginId: string;
  pluginVersion: string;
  manifestSha256: string;
}
export interface ClinicalRoleSnapshotDeclaration {
  version: '1';
  sources: TrustedManifestSource[];
  guidanceDigest: string;
  snapshotDigest: string;
  clinicalRoles: ReturnType<typeof createClinicalRoleSnapshot>;
}
interface SnapshotLike {
  version: unknown;
  digest: unknown;
  roles: readonly { id: string; version: string; guidance?: unknown }[];
  requirements: unknown;
}
const asRecordValue = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const snapshotFrom = (value: unknown): SnapshotLike | undefined => {
  const record = asRecordValue(value);
  if (!record) return undefined;
  if (Array.isArray(record.roles)) return record as unknown as SnapshotLike;
  const inner = asRecordValue(record.clinicalRoles);
  if (inner && Array.isArray(inner.roles)) return inner as unknown as SnapshotLike;
  return undefined;
};
/** 与 platform-knowledge clinicalRoles.ts 同一快照内容摘要定义（sha256(JSON.stringify({version,roles,requirements}))）。 */
export function snapshotContentDigest(snapshot: { version: unknown; roles: unknown; requirements: unknown }): string {
  return createHash('sha256')
    .update(JSON.stringify({ version: snapshot.version, roles: snapshot.roles, requirements: snapshot.requirements }))
    .digest('hex');
}
function readTrustedManifestSource(root: string): { source: TrustedManifestSource; input: ClinicalRoleManifestInput } | null {
  if (typeof root !== 'string' || !root || !isAbsolute(root)) {
    throw new PlatformError(GUIDANCE_SNAPSHOT_MISMATCH, `受信包根路径非法：${String(root).slice(0, 200)}`);
  }
  const manifestPath = join(root, 'knowledge', 'manifest.json');
  const packagePath = join(root, 'package.json');
  if (!existsSync(manifestPath) || !existsSync(packagePath)) return null;
  let raw: Buffer;
  let value: unknown;
  let pkg: { version?: unknown };
  try {
    raw = readFileSync(manifestPath);
    value = JSON.parse(raw.toString('utf8'));
    pkg = JSON.parse(readFileSync(packagePath, 'utf8')) as { version?: unknown };
  } catch (error) {
    throw new PlatformError(GUIDANCE_SNAPSHOT_MISMATCH, `受信包 manifest 不可读：${root} (${error instanceof Error ? error.message.slice(0, 120) : 'UNKNOWN'})`);
  }
  const record = asRecordValue(value);
  if (record && record.clinicalRoles === undefined && record.clinicalRoleRequirements === undefined) return null;
  const manifest = parseKnowledgeManifest(value);
  const pluginVersion = identifier(String(pkg.version ?? ''));
  return {
    input: { manifest, pluginVersion },
    source: { root, pluginId: manifest.pluginId, pluginVersion, manifestSha256: sha256Buffer(raw) },
  };
}

/** 部署期：从受信包根独立读盘（package.json + knowledge/manifest.json）重算临床角色快照并生成声明。 */
export function buildClinicalRoleSnapshotDeclaration(packageRoots: readonly string[]): ClinicalRoleSnapshotDeclaration {
  const inputs: ClinicalRoleManifestInput[] = [];
  const sources: TrustedManifestSource[] = [];
  for (const root of packageRoots) {
    const read = readTrustedManifestSource(root);
    if (read === null) continue;
    inputs.push(read.input);
    sources.push(read.source);
  }
  if (inputs.length === 0) throw new PlatformError(GUIDANCE_SNAPSHOT_MISMATCH, '未找到任何声明临床角色的受信包 manifest');
  const snapshot = createClinicalRoleSnapshot(inputs);
  const guidanceDigest = computeGuidanceDigest(snapshot.roles.map(({ id, version, guidance }) => ({ roleId: id, version, guidance })));
  return { version: '1', sources, guidanceDigest, snapshotDigest: snapshot.digest, clinicalRoles: snapshot };
}

/** 生产逐跳校验：manifest 只能来自受信包磁盘字节（不取待验文件自报摘要），
 *  各跳经共用 verifyGuidanceChain 比对；仅校验本阶段有真实来源的 hops，缺证据在严格模式拒绝、默认关留痕。 */
export interface ProductionGuidanceInput {
  packageRoots?: readonly string[];
  declaration?: unknown;
  release?: unknown;
  plan?: unknown;
  worker?: unknown;
  requiredRoles?: unknown;
  actualRoles?: unknown;
  hops?: readonly GuidanceHopName[];
  /** 加载期/边界诊断（坏声明、越界、读失败）：纳入差异集，默认关留痕、严格模式拒绝。 */
  extraDifferences?: readonly GuidanceDifference[];
  env?: Readonly<Record<string, string | undefined>>;
  strict?: boolean;
}
export interface ProductionGuidanceResult {
  ok: boolean;
  strict: boolean;
  verified: boolean;
  digest?: string;
  differences: readonly GuidanceDifference[];
  code?: typeof GUIDANCE_SNAPSHOT_MISMATCH;
  atHop?: GuidanceHopName;
  details?: GuidanceDifference;
  sources?: readonly TrustedManifestSource[];
}
export function verifyClinicalGuidanceProduction(input: ProductionGuidanceInput): ProductionGuidanceResult {
  const declared = asRecordValue(input.declaration);
  const declaredSources = declared && Array.isArray(declared.sources)
    ? declared.sources.filter((entry): entry is Record<string, unknown> => asRecordValue(entry) !== undefined) as Record<string, unknown>[]
    : undefined;
  const roots = input.packageRoots ?? (declaredSources !== undefined ? declaredSources.map((entry) => String(entry.root ?? '')) : undefined);
  const extras: GuidanceDifference[] = [];
  let manifestRoles: { roleId: string; version: string; guidance: string }[] | undefined;
  let sources: TrustedManifestSource[] | undefined;
  if (roots !== undefined && roots.length > 0) {
    const declaredByRoot = new Map((declaredSources ?? []).map((entry) => [String(entry.root ?? ''), entry]));
    const inputs: ClinicalRoleManifestInput[] = [];
    const actualSources: TrustedManifestSource[] = [];
    let failed = false;
    for (const root of roots) {
      try {
        const read = readTrustedManifestSource(root);
        if (read === null) {
          failed = true;
          extras.push({ atHop: 'manifest', reason: 'HOP_MISSING', message: `受信包 ${String(root).slice(0, 200)} 缺少 knowledge/manifest.json` });
          continue;
        }
        inputs.push(read.input);
        actualSources.push(read.source);
        const expected = declaredByRoot.get(String(root));
        if (expected && (expected.pluginId !== read.source.pluginId
          || expected.pluginVersion !== read.source.pluginVersion
          || expected.manifestSha256 !== read.source.manifestSha256)) {
          extras.push({
            atHop: 'manifest',
            reason: 'ROLE_CHANGED',
            message: `受信包 ${read.source.pluginId} manifest 字节/版本与部署声明摘要不一致`,
            expectedDigest: typeof expected.manifestSha256 === 'string' ? expected.manifestSha256 : undefined,
            actualDigest: read.source.manifestSha256,
          });
        }
      } catch (error) {
        failed = true;
        extras.push({
          atHop: 'manifest',
          reason: 'HOP_MISSING',
          message: `受信包 manifest 读取失败：${error instanceof Error ? error.message.slice(0, 160) : 'UNKNOWN'}`,
        });
      }
    }
    if (!failed && inputs.length > 0) {
      try {
        const snapshot = createClinicalRoleSnapshot(inputs);
        manifestRoles = snapshot.roles.map(({ id, version, guidance }) => ({ roleId: id, version, guidance }));
        sources = actualSources;
      } catch (error) {
        extras.push({
          atHop: 'manifest',
          reason: 'ROLE_INVALID',
          message: `受信包快照重算失败：${error instanceof Error ? error.message.slice(0, 160) : 'UNKNOWN'}`,
        });
      }
    }
  }
  const checkSnapshot = (hop: GuidanceHopName, snapshot: SnapshotLike | undefined): void => {
    if (!snapshot) return;
    if (typeof snapshot.version !== 'string' || typeof snapshot.digest !== 'string'
      || !Array.isArray(snapshot.roles) || !Array.isArray(snapshot.requirements)) {
      extras.push({ atHop: hop, reason: 'ROLE_INVALID', message: `${hop} 快照结构不完整` });
      return;
    }
    const recomputed = snapshotContentDigest(snapshot);
    if (recomputed !== snapshot.digest) {
      extras.push({
        atHop: hop,
        reason: 'DECLARED_DIGEST_MISMATCH',
        expectedDigest: recomputed,
        actualDigest: snapshot.digest,
        message: `${hop} 声明快照摘要与内容重算不一致`,
      });
    }
  };
  const declarationSnapshot = snapshotFrom(declared);
  const releaseSnapshot = snapshotFrom(input.release);
  const planSnapshot = snapshotFrom(input.plan);
  checkSnapshot('deploymentRoles', declarationSnapshot);
  checkSnapshot('releaseRoles', releaseSnapshot);
  checkSnapshot('planRoles', planSnapshot);
  if (declared && declarationSnapshot && typeof declared.snapshotDigest === 'string'
    && declared.snapshotDigest !== declarationSnapshot.digest) {
    const declaredSnapshotDigest = String(declared.snapshotDigest);
    extras.push({
      atHop: 'deploymentRoles',
      reason: 'DECLARED_DIGEST_MISMATCH',
      expectedDigest: String(declarationSnapshot.digest),
      actualDigest: declaredSnapshotDigest,
      message: 'deploymentRoles 声明的 snapshotDigest 与 clinicalRoles.digest 不一致',
    });
  }
  const deploymentRolesInput = declared === undefined ? undefined : {
    ...(typeof declared.guidanceDigest === 'string' ? { guidanceDigest: declared.guidanceDigest } : {}),
    ...(declarationSnapshot ? { roles: declarationSnapshot.roles }
      : Array.isArray(declared.roles) ? { roles: declared.roles } : {}),
  };
  const releaseRolesInput = releaseSnapshot ? { roles: releaseSnapshot.roles }
    : Array.isArray(input.release) ? { roles: input.release } : undefined;
  const planRolesInput = planSnapshot ? { roles: planSnapshot.roles }
    : Array.isArray(input.plan) ? { roles: input.plan } : undefined;
  const workerRecord = asRecordValue(input.worker);
  const workerRolesInput = Array.isArray(input.worker) ? { roles: input.worker }
    : workerRecord && Array.isArray(workerRecord.roles) ? { roles: workerRecord.roles } : undefined;
  const verify = verifyGuidanceChain({
    ...(manifestRoles !== undefined ? { manifest: { roles: manifestRoles } } : {}),
    ...(deploymentRolesInput !== undefined ? { deploymentRoles: deploymentRolesInput } : {}),
    ...(releaseRolesInput !== undefined ? { releaseRoles: releaseRolesInput } : {}),
    ...(planRolesInput !== undefined ? { planRoles: planRolesInput } : {}),
    ...(workerRolesInput !== undefined ? { workerRoles: workerRolesInput } : {}),
    ...(input.requiredRoles !== undefined ? { requiredRoles: input.requiredRoles } : {}),
    ...(input.actualRoles !== undefined ? { actualRoles: input.actualRoles } : {}),
    strict: false,
    env: {},
  });
  const expectedHops = new Set<GuidanceHopName>(input.hops ?? [
    'manifest', 'deploymentRoles', 'releaseRoles', 'planRoles', 'workerRoles',
    ...(input.requiredRoles !== undefined || input.actualRoles !== undefined ? ['requiredVsActual' as const] : []),
  ]);
  // 加载期明确诊断优先呈现（坏声明/越界/读失败先于泛化 HOP_MISSING），默认关仍完整留痕。
  const combined = [...(input.extraDifferences ?? []), ...verify.differences, ...extras]
    .filter((item) => expectedHops.has(item.atHop));
  let digest: string | undefined;
  if (manifestRoles !== undefined) {
    try {
      digest = computeGuidanceDigest(manifestRoles);
    } catch {
      digest = undefined;
    }
  }
  const strict = input.strict ?? guidanceStrictEnabled(input.env ?? process.env);
  if (combined.length === 0) {
    return {
      ok: true, strict, verified: true, differences: [],
      ...(digest !== undefined ? { digest } : {}),
      ...(sources !== undefined ? { sources } : {}),
    };
  }
  if (!strict) {
    return {
      ok: true, strict: false, verified: false, differences: combined,
      ...(digest !== undefined ? { digest } : {}),
      ...(sources !== undefined ? { sources } : {}),
    };
  }
  const first = combined[0];
  return {
    ok: false, strict: true, verified: false, code: GUIDANCE_SNAPSHOT_MISMATCH,
    atHop: first.atHop, details: first, differences: combined,
  };
}
export function requireProductionGuidance(result: ProductionGuidanceResult): ProductionGuidanceResult {
  if (result.ok) return result;
  const detail = result.details;
  throw new PlatformError(
    GUIDANCE_SNAPSHOT_MISMATCH,
    detail ? `${detail.atHop}:${detail.reason} ${detail.message}` : GUIDANCE_SNAPSHOT_MISMATCH,
  );
}

const sha256Buffer = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
const canonical = (value: unknown): string => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  throw new PlatformError('PLATFORM_NON_JSON_VALUE');
};
const descriptorText = (value: unknown, max: number, field: string): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new PlatformError('APP_DESCRIPTOR_INVALID', field);
  }
  return value;
};
const descriptorList = (value: unknown, field: string): string[] => {
  if (
    !Array.isArray(value) ||
    value.length > 20 ||
    value.some((item) => typeof item !== 'string' || !item.trim() || item.length > 100)
  ) {
    throw new PlatformError('APP_DESCRIPTOR_INVALID', field);
  }
  return [...new Set(value.map((item) => item.trim()))];
};
/** 声明式选角映射（目标 §1/§3）：输入工件类型 → 临床角色主题。封闭校验：≤32 个工件类型、
 *  键与值都是标识符、每类型 ≤8 个主题。声明缺失合法（该应用不做文档类型选角）。 */
const clinicalRoleTopicHints = (value: unknown): Record<string, string[]> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('APP_DESCRIPTOR_INVALID', 'clinicalRoleTopicHints');
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 32) throw new PlatformError('APP_DESCRIPTOR_INVALID', 'clinicalRoleTopicHints size');
  const hints: Record<string, string[]> = {};
  for (const [artifactType, topics] of entries) {
    identifier(artifactType);
    if (!Array.isArray(topics) || topics.length === 0 || topics.length > 8
      || topics.some((topic) => typeof topic !== 'string' || !identifier(String(topic)))) {
      throw new PlatformError('APP_DESCRIPTOR_INVALID', `clinicalRoleTopicHints.${artifactType}`);
    }
    hints[artifactType] = [...new Set(topics as string[])];
  }
  return hints;
};

/** Recursive, sorted, POSIX-path digest of every file under a directory — the executor-bytes
 *  identity both scripts share. A missing directory hashes as the empty set (callers that
 *  require a build check existence first, so this only normalizes the formula). */
export function directoryDigest(dir: string): string {
  const files: Array<[string, string]> = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      const full = join(current, name);
      const info = statSync(full);
      if (info.isDirectory()) walk(full);
      else files.push([relative(dir, full).replaceAll('\\', '/'), sha256Buffer(readFileSync(full))]);
    }
  };
  if (existsSync(dir)) walk(dir);
  return sha256Buffer(Buffer.from(JSON.stringify(files), 'utf8'));
}

/** The plugin id the executor registers in cordis: the `cordis.patch.yml` registration id wins
 *  over the npm name with its scope stripped (npm scopes are not valid plan identifiers). */
export function pluginIdFrom(manifest: { name?: string }, patchYaml?: string): string {
  if (patchYaml) {
    const match = /^\s*-\s*id:\s*([A-Za-z0-9][A-Za-z0-9._:/-]*)\s*$/m.exec(patchYaml);
    if (match) return match[1];
  }
  return String(manifest.name ?? '').replace(/^@[^/]+\//, '');
}

/** Verification-gate bundle identity: the registration gate has no worker profile to read, so
 *  its bundle facts are synthetic but deterministic and labeled by this one shared formula.
 *  The gate proves manifest→draft conversion rules, not deployment byte-equality; deployment
 *  derives its profile-based bundle facts in `scripts/workbench-deployment.cjs`. */
export function verificationBundleDigest(input: { appId: string; version: string; artifactDigest: string }): string {
  return sha256Buffer(Buffer.from(canonical(input), 'utf8'));
}

export interface ReleaseVersionMap {
  appId: string;
  /** package.json version — also the plugin package version. */
  appVersion: string;
  capabilityId: string;
  /** Declared in application.json; independent of the two package.json-derived versions. */
  capabilityVersion: string;
  pluginId: string;
  pluginVersion: string;
  artifactDigest: string;
}

export interface BuildAppReleaseDraftInput {
  /** Parsed application.json of the business plugin. */
  application: unknown;
  /** Parsed package.json of the business plugin. */
  manifest: { name?: string; version: string };
  pluginId: string;
  artifactDigest: string;
  runtimeBundleDigest: string;
  /** Validated knowledge declarations from the plugins included in this release. */
  clinicalRoleManifests?: readonly ClinicalRoleManifestInput[];
}

/** Build the AppReleaseDraft for one business plugin from its declared manifests. Every field
 *  mapping lives here — adding a descriptor field means changing this function and nothing
 *  else, and both assembly and verification then see the same bytes. */
export function buildAppReleaseDraft(
  input: BuildAppReleaseDraftInput,
): { draft: AppReleaseDraft; versions: ReleaseVersionMap } {
  const { application, manifest, pluginId, artifactDigest, runtimeBundleDigest } = input;
  if (!application || typeof application !== 'object' || Array.isArray(application)) {
    throw new PlatformError('APP_DESCRIPTOR_INVALID', 'application.json');
  }
  const app = application as Record<string, unknown>;
  const appId = identifier(app.appId);
  const capabilityId = identifier(app.capabilityId);
  if (!app.capabilityVersion) {
    throw new PlatformError('APP_DESCRIPTOR_INVALID', 'application.json capabilityVersion (declared, independent of package version)');
  }
  const capabilityVersion = identifier(app.capabilityVersion);
  if (!manifest.version || typeof manifest.version !== 'string') {
    throw new PlatformError('APP_DESCRIPTOR_INVALID', 'package.json version');
  }
  identifier(manifest.version);
  const displayName = descriptorText(app.displayName, 200, 'displayName');
  const description = descriptorText(app.description, 4000, 'description');

  // 场景/问责扩展字段（registry 的 ScenarioAwareDescriptor）：accountability 原样透传（同 inputSchema），
  // 三要素齐全等封闭校验在登记侧 validateDraft 做，装配层只保证 defaultScenario 是标识符。
  const descriptor: AppReleaseDraft['descriptor'] & {
    defaultScenario?: string;
    accountability?: unknown;
  } = {
    appId,
    version: manifest.version,
    displayName,
    description,
    ...(app.listingTypes !== undefined ? { listingTypes: descriptorList(app.listingTypes, 'listingTypes') } : {}),
    ...(app.materialRoles !== undefined ? { materialRoles: descriptorList(app.materialRoles, 'materialRoles') } : {}),
    ...(app.resultTypes !== undefined ? { resultTypes: descriptorList(app.resultTypes, 'resultTypes') } : {}),
    // Declarative result views (E1-5/W6): mapped through untouched so the registry's
    // validateResultViews is the single authority on shape. Omitting this mapping silently
    // dropped every business declaration before it reached releaseOf's view-identity digest.
    ...(app.resultViews !== undefined
      ? { resultViews: app.resultViews as NonNullable<AppReleaseDraft['descriptor']['resultViews']> }
      : {}),
    ...(app.knowledgePluginId !== undefined ? { knowledgePluginId: identifier(app.knowledgePluginId) } : {}),
    ...(app.clinicalRoleTopicHints !== undefined
      ? { clinicalRoleTopicHints: clinicalRoleTopicHints(app.clinicalRoleTopicHints) }
      : {}),
    ...(app.inputSchema !== undefined ? { inputSchema: app.inputSchema } : {}),
    ...(app.inputSchemaVersion !== undefined ? { inputSchemaVersion: identifier(app.inputSchemaVersion) } : {}),
    ...(app.defaultScenario !== undefined ? { defaultScenario: identifier(app.defaultScenario) } : {}),
    ...(app.accountability !== undefined ? { accountability: app.accountability } : {}),
  };

  const knowledgePluginId = descriptor.knowledgePluginId ?? pluginId;
  const roleSources = input.clinicalRoleManifests?.filter(({ manifest: source }) =>
    source.pluginId === knowledgePluginId || source.clinicalRoles?.length);
  const clinicalRoles = roleSources?.length ? createClinicalRoleSnapshot(roleSources) : undefined;
  const draft: AppReleaseDraft = {
    ...(clinicalRoles && (clinicalRoles.roles.length || clinicalRoles.requirements.length) ? { clinicalRoles } : {}),
    descriptor,
    requiredCapabilities: [{ capabilityId, version: capabilityVersion }],
    providers: [
      {
        capabilityId,
        version: capabilityVersion,
        pluginId,
        pluginVersion: manifest.version,
        artifactDigest,
        protocolVersion: typeof app.protocolVersion === 'string' ? identifier(app.protocolVersion) : '1',
        inputSchemaVersion: typeof app.inputSchemaVersion === 'string' ? identifier(app.inputSchemaVersion) : '1',
        outputSchemaVersion: typeof app.outputSchemaVersion === 'string' ? identifier(app.outputSchemaVersion) : '1',
        dependencies: [],
      },
    ],
    runtimeBundleDigest,
  };
  return {
    draft,
    versions: { appId, appVersion: manifest.version, capabilityId, capabilityVersion, pluginId, pluginVersion: manifest.version, artifactDigest },
  };
}

// ---------------------------------------------------------------------------------------------
// D08 release envelope: two separately digested segments.
//
// - `source` answers "where did these bytes come from": the locked upstream engine checkout's
//   commit and package version, the upstream package versions the profile mounts, and the
//   generator's own non-secret input declarations.
// - `effective` answers "which bytes will the worker mount": profile identity and bundle order,
//   every enabled patch/overlay by logical id (the deployment supplies the install paths at
//   verification time), the SDK/adapter versions, the dependency lock, the plugin package bodies
//   and the non-secret model route.
//
// The envelope is path-independent on purpose: only logical ids are hashed, so two install
// locations holding the same bytes recompute the same envelope. Credentials are never part of it;
// a route names the environment variable its adapter reads, not its value.

export interface EnvelopeEngineIdentity {
  /** Directory name of the engine checkout, never an absolute install path. */
  checkout: string;
  /** 40-hex commit of the engine checkout, or 'unknown' only for an explicit development double. */
  commit: string;
  package: string;
  version: string;
}
export interface EnvelopePackageVersion { name: string; version: string; }
export interface EnvelopeFileLock { id: string; digest: string; }
export interface EnvelopePluginLock { packageId: string; lib: string; }
export interface EnvelopeDependencyLock { id: string; digest: string; }
export interface EnvelopeModelRoute {
  provider: string; model: string; baseURL: string;
  /** Environment variable NAME only — the value never enters the envelope. */
  apiKeyEnv: string;
  adapter: string; adapterVersion: string;
}
export interface ReleaseEnvelopeSource {
  engine: EnvelopeEngineIdentity;
  packages: EnvelopePackageVersion[];
  generator: { script: string; inputs: Record<string, unknown> };
  developmentDouble: boolean;
  digest: string;
}
export interface ReleaseEnvelopeEffective {
  profile: string;
  runtimeBundleDigest: string;
  bundles: string[];
  patches: EnvelopeFileLock[];
  overlays: EnvelopeFileLock[];
  sdk: { client: string; version: string };
  dependencies: { lock: EnvelopeDependencyLock | null };
  plugins: EnvelopePluginLock[];
  model: { defaultSelectionId: string; routes: EnvelopeModelRoute[] };
  digest: string;
}
export interface ReleaseEnvelope {
  envelopeVersion: '1';
  source: ReleaseEnvelopeSource;
  effective: ReleaseEnvelopeEffective;
}
export interface ReleaseEnvelopeInput {
  source: Omit<ReleaseEnvelopeSource, 'digest' | 'developmentDouble'> & { developmentDouble?: boolean };
  effective: Omit<ReleaseEnvelopeEffective, 'digest'>;
}

const DIGEST_HEX = /^[a-f0-9]{64}$/;
const COMMIT_HEX = /^[0-9a-f]{40}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Any field that could carry a secret is refused by name; `apiKeyEnv` is the sole exception
 *  because it holds an environment variable name, not a value. */
const CREDENTIAL_KEY = /(api[_-]?key|secret|token|password|credential|access[_-]?key|private[_-]?key|authorization)/i;

const invalid = (field: string): never => {
  throw new PlatformError('WORKER_ENVELOPE_INVALID', field);
};
const closedObject = (
  value: unknown,
  allowed: readonly string[],
  field: string,
): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid(field);
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (allowed.includes(key)) continue;
    if (key !== 'apiKeyEnv' && CREDENTIAL_KEY.test(key)) {
      throw new PlatformError('WORKER_ENVELOPE_CREDENTIAL_FIELD', `${field}.${key}`);
    }
    throw new PlatformError('WORKER_ENVELOPE_UNKNOWN_FIELD', `${field}.${key}`);
  }
  return record;
};
const text = (value: unknown, field: string, max = 200): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) return invalid(field);
  return value;
};
const digestText = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !DIGEST_HEX.test(value)) return invalid(field);
  return value;
};
const labelList = (value: unknown, field: string): string[] => {
  if (!Array.isArray(value) || value.length === 0 || value.length > 200) return invalid(field);
  const list = value.map((entry, index) => text(entry, `${field}.${index}`, 160));
  if (new Set(list).size !== list.length) return invalid(`${field} (duplicate)`);
  return list;
};
const fileLocks = (value: unknown, field: string): EnvelopeFileLock[] => {
  if (!Array.isArray(value) || value.length > 200) return invalid(field);
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const record = closedObject(entry, ['id', 'digest'], `${field}.${index}`);
    const id = text(record.id, `${field}.${index}.id`, 160);
    if (seen.has(id)) return invalid(`${field} duplicate ${id}`);
    seen.add(id);
    return { id, digest: digestText(record.digest, `${field}.${id}`) };
  });
};
const pluginLocks = (value: unknown, field: string): EnvelopePluginLock[] => {
  if (!Array.isArray(value) || value.length > 200) return invalid(field);
  return value.map((entry, index) => {
    const record = closedObject(entry, ['packageId', 'lib'], `${field}.${index}`);
    return {
      packageId: text(record.packageId, `${field}.${index}.packageId`),
      lib: digestText(record.lib, `${field}.${index}.lib`),
    };
  });
};
const modelRoutes = (value: unknown, field: string): EnvelopeModelRoute[] => {
  if (!Array.isArray(value) || value.length === 0 || value.length > 10) return invalid(field);
  return value.map((entry, index) => {
    const record = closedObject(
      entry,
      ['provider', 'model', 'baseURL', 'apiKeyEnv', 'adapter', 'adapterVersion'],
      `${field}.${index}`,
    );
    const baseURL = text(record.baseURL, `${field}.${index}.baseURL`, 500);
    // A URL with embedded userinfo would carry credentials into the envelope.
    if (baseURL.includes('@')) {
      throw new PlatformError('WORKER_ENVELOPE_CREDENTIAL_FIELD', `${field}.${index}.baseURL`);
    }
    const apiKeyEnv = text(record.apiKeyEnv, `${field}.${index}.apiKeyEnv`, 100);
    if (!ENV_NAME.test(apiKeyEnv)) return invalid(`${field}.${index}.apiKeyEnv`);
    return {
      provider: text(record.provider, `${field}.${index}.provider`),
      model: text(record.model, `${field}.${index}.model`),
      baseURL,
      apiKeyEnv,
      adapter: text(record.adapter, `${field}.${index}.adapter`),
      adapterVersion: text(record.adapterVersion, `${field}.${index}.adapterVersion`),
    };
  });
};
/** Free-form generator declarations may not smuggle a credential under a nested key. */
const assertNoCredentialFields = (value: unknown, path: string): void => {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoCredentialFields(entry, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (key !== 'apiKeyEnv' && CREDENTIAL_KEY.test(key)) {
      throw new PlatformError('WORKER_ENVELOPE_CREDENTIAL_FIELD', `${path}.${key}`);
    }
    assertNoCredentialFields(nested, `${path}.${key}`);
  }
};
const envelopeDigest = (body: unknown, segment: string): string => {
  try {
    return sha256Buffer(Buffer.from(canonical(body), 'utf8'));
  } catch (error) {
    if (error instanceof PlatformError) return invalid(`${segment} body is not plain JSON`);
    throw error;
  }
};

function sourceFacts(input: unknown): Omit<ReleaseEnvelopeSource, 'digest'> {
  const record = closedObject(input, ['engine', 'packages', 'generator', 'developmentDouble', 'digest'], 'source');
  const engineRecord = closedObject(record.engine, ['checkout', 'commit', 'package', 'version'], 'source.engine');
  const developmentDouble = record.developmentDouble;
  if (typeof developmentDouble !== 'boolean') return invalid('source.developmentDouble');
  const commit = engineRecord.commit;
  const commitValid = typeof commit === 'string' &&
    (COMMIT_HEX.test(commit) || (developmentDouble === true && commit === 'unknown'));
  if (!commitValid) return invalid('source.engine.commit');
  if (!Array.isArray(record.packages) || record.packages.length > 200) return invalid('source.packages');
  const packages = record.packages.map((entry, index) => {
    const pkg = closedObject(entry, ['name', 'version'], `source.packages.${index}`);
    return {
      name: text(pkg.name, `source.packages.${index}.name`),
      version: text(pkg.version, `source.packages.${index}.version`, 100),
    };
  });
  const generatorRecord = closedObject(record.generator, ['script', 'inputs'], 'source.generator');
  const inputs = generatorRecord.inputs;
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) return invalid('source.generator.inputs');
  const body = {
    engine: {
      checkout: text(engineRecord.checkout, 'source.engine.checkout', 160),
      commit: commit as string,
      package: text(engineRecord.package, 'source.engine.package'),
      version: text(engineRecord.version, 'source.engine.version', 100),
    },
    packages,
    generator: {
      script: text(generatorRecord.script, 'source.generator.script', 300),
      inputs: inputs as Record<string, unknown>,
    },
    developmentDouble,
  };
  assertNoCredentialFields(body.generator.inputs, 'source.generator.inputs');
  return body;
}

function envelopeSourceBody(input: unknown): ReleaseEnvelopeSource {
  const record = closedObject(input, ['engine', 'packages', 'generator', 'developmentDouble', 'digest'], 'source');
  const body = sourceFacts(record);
  const digest = digestText(record.digest, 'source.digest');
  if (envelopeDigest(body, 'source') !== digest) {
    throw new PlatformError('WORKER_ENVELOPE_SOURCE_DIGEST_MISMATCH', 'source');
  }
  return { ...body, digest };
}

function effectiveFacts(input: unknown): Omit<ReleaseEnvelopeEffective, 'digest'> {
  const record = closedObject(
    input,
    ['profile', 'runtimeBundleDigest', 'bundles', 'patches', 'overlays', 'sdk', 'dependencies', 'plugins', 'model', 'digest'],
    'effective',
  );
  const sdkRecord = closedObject(record.sdk, ['client', 'version'], 'effective.sdk');
  const dependenciesRecord = closedObject(record.dependencies, ['lock'], 'effective.dependencies');
  let lock: EnvelopeDependencyLock | null = null;
  if (dependenciesRecord.lock !== null) {
    const lockRecord = closedObject(dependenciesRecord.lock, ['id', 'digest'], 'effective.dependencies.lock');
    lock = {
      id: text(lockRecord.id, 'effective.dependencies.lock.id', 300),
      digest: digestText(lockRecord.digest, 'effective.dependencies.lock.digest'),
    };
  }
  const modelRecord = closedObject(record.model, ['defaultSelectionId', 'routes'], 'effective.model');
  const body = {
    profile: text(record.profile, 'effective.profile', 160),
    runtimeBundleDigest: digestText(record.runtimeBundleDigest, 'effective.runtimeBundleDigest'),
    bundles: labelList(record.bundles, 'effective.bundles'),
    patches: fileLocks(record.patches, 'effective.patches'),
    overlays: fileLocks(record.overlays, 'effective.overlays'),
    sdk: {
      client: text(sdkRecord.client, 'effective.sdk.client'),
      version: text(sdkRecord.version, 'effective.sdk.version', 100),
    },
    dependencies: { lock },
    plugins: pluginLocks(record.plugins, 'effective.plugins'),
    model: {
      defaultSelectionId: text(modelRecord.defaultSelectionId, 'effective.model.defaultSelectionId', 300),
      routes: modelRoutes(modelRecord.routes, 'effective.model.routes'),
    },
  };
  return body;
}

function envelopeEffectiveBody(input: unknown): ReleaseEnvelopeEffective {
  const record = closedObject(
    input,
    ['profile', 'runtimeBundleDigest', 'bundles', 'patches', 'overlays', 'sdk', 'dependencies', 'plugins', 'model', 'digest'],
    'effective',
  );
  const body = effectiveFacts(record);
  const digest = digestText(record.digest, 'effective.digest');
  if (envelopeDigest(body, 'effective') !== digest) {
    throw new PlatformError('WORKER_ENVELOPE_EFFECTIVE_DIGEST_MISMATCH', 'effective');
  }
  return { ...body, digest };
}

/** Seal and validate an envelope. No digest is accepted from the caller: both segment digests are
 *  recomputed here, so a hand-edited field never survives construction. */
export function buildReleaseEnvelope(input: ReleaseEnvelopeInput): ReleaseEnvelope {
  const source = sourceFacts({ ...input.source, developmentDouble: input.source.developmentDouble ?? false });
  const effective = effectiveFacts(input.effective);
  return assertReleaseEnvelope({
    envelopeVersion: '1',
    source: { ...source, digest: envelopeDigest(source, 'source') },
    effective: { ...effective, digest: envelopeDigest(effective, 'effective') },
  });
}

/** Verify a stored envelope's structure and both segment digests. The effective-byte recomputation
 *  against installed files lives in `artifact-verify.ts`; this is the pure record check. */
export function assertReleaseEnvelope(value: unknown): ReleaseEnvelope {
  const record = closedObject(value, ['envelopeVersion', 'source', 'effective'], 'envelope');
  if (record.envelopeVersion !== '1') return invalid('envelopeVersion');
  return {
    envelopeVersion: '1',
    source: envelopeSourceBody(record.source),
    effective: envelopeEffectiveBody(record.effective),
  };
}

/** Read the locked upstream engine identity from its own checkout. `upstream/` is not a git
 *  repository, so a query against it silently resolves to the enclosing company repository
 *  (D08 defect: 5e69596 reported instead of the engine's 9c2670d). This function only accepts a
 *  checkout that resolves to itself and carries a package.json; anything else refuses. */
export function readEngineIdentity(checkoutDir: string): EnvelopeEngineIdentity {
  let commit = '';
  try {
    commit = execFileSync('git', ['-C', checkoutDir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    commit = '';
  }
  let manifest: { name?: unknown; version?: unknown } | undefined;
  try {
    manifest = JSON.parse(readFileSync(join(checkoutDir, 'package.json'), 'utf8'));
  } catch {
    manifest = undefined;
  }
  if (
    !COMMIT_HEX.test(commit) ||
    typeof manifest?.name !== 'string' ||
    typeof manifest?.version !== 'string' ||
    !manifest.name ||
    !manifest.version
  ) {
    throw new PlatformError(
      'WORKER_ENVELOPE_ENGINE_UNKNOWN',
      `${checkoutDir} (git HEAD and package.json are both required)`,
    );
  }
  return {
    checkout: basename(checkoutDir),
    commit,
    package: manifest.name,
    version: manifest.version,
  };
}
