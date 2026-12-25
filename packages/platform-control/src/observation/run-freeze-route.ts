/** EL-01 冻结运行证据只读查询路由（GET /api/runs/:runId/run-freeze）。
 *
 *  只读：不写控制面库、不写冻结目录、不落盘。真实主体先经 service.getRun（run.read + 项目/租户范围）
 *  授权，授权先于一切状态输出。受信数据源只取已授权 run 的可信上下文：项目（run.workspace.projectId）、
 *  租户（run.knowledge.orgId，缺失即拒绝、不兜底 default）与项目工作区（run.workspace.executionDirectory ?? directory），
 *  冻结包还必须在摘要覆盖的 binding 中与该 run/项目/租户/round 强绑定；请求只可带 roundId/digest
 *  作过滤标识，不能指定路径，也不作为绑定依据；round 只取已授权 RunRecord 冻结的结构化 roundId（A11），
 *  禁止解析 goal 文本或用默认值兜底；不匹配或无绑定一律拒绝且不回显任何其他项目内容。
 *  开关 DVP_RUN_FREEZE 默认关：关闭时不暴露冻结包（NOT_FROZEN / DVP_RUN_FREEZE_DISABLED）。
 *  未冻结（开关关/无冻结包）与已冻结但缺维度（nulls/缺键原因码，不得误判 complete）分开表达。
 *  冻结包只是只读环境复现证据，不代表运行已完成、已评分或正式可用。 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

export const FREEZE_SCHEMA_VERSION = 'run-freeze/v1';
export const FREEZE_DIMENSIONS = ['app', 'knowledge', 'roles', 'model', 'input', 'formation', 'timeline'] as const;
export const RUN_FREEZE_FLAG_ENV = 'DVP_RUN_FREEZE';
export const RUN_FREEZE_ROOT_ENV = 'DSH_DVP_FREEZE_ROOT';
export const RUN_FREEZE_UPSTREAM_CONTACT = 'scripts/lib/dvp-observation/run-freeze.mjs:buildRunFreezeBinding/collectRunFreeze/writeRunFreeze';
const FREEZE_FILE_PATTERN = /^[a-f0-9]{64}\.json$/i;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BINDING_FIELDS = ['tenantId', 'projectId', 'runId', 'roundId'] as const;
const BINDING_MISMATCH: Record<(typeof BINDING_FIELDS)[number], string> = {
  tenantId: 'TENANT_MISMATCH',
  projectId: 'PROJECT_MISMATCH',
  runId: 'RUN_MISMATCH',
  roundId: 'ROUND_MISMATCH',
};

/** 已授权 run 的可信上下文：由装配侧从 service.getRun 的服务端记录解析，绝不由请求传入。 */
export interface RunFreezeRunContext {
  runId: string;
  projectId: string | null;
  tenantId: string | null;
  /** 已授权 RunRecord 冻结的结构化 roundId（A11 由服务端从已落库 Work.batch 派生校验），缺失为 null。 */
  roundId: string | null;
  /** 控制面 RunRecord.workspace 的可信项目工作区根（executionDirectory ?? directory）。 */
  workspaceRoot: string | null;
}

export interface RunFreezeRouteDeps {
  /** 真实主体 + 项目范围的 Run 读授权；返回服务端解析的可信 run 关联上下文，抛错即拒绝。 */
  authorizeRun: (runId: string) => RunFreezeRunContext;
  /** 部署环境（DVP_RUN_FREEZE 开关与可选 DSH_DVP_FREEZE_ROOT 配置约束）；缺省 process.env。 */
  env?: Readonly<Record<string, string | undefined>>;
}

export interface RunFreezeRouteQuery {
  get(name: string): string | null;
}

export interface RunFreezeRouteRequest {
  method: string;
  segments: readonly string[];
  query: RunFreezeRouteQuery;
}

export interface RunFreezeRouteResponse {
  status: number;
  body: unknown;
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256_PATTERN.test(value);
}

function isSafeIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && SAFE_IDENTIFIER_PATTERN.test(value) && !value.includes('..');
}

function normalizeForCanonical(input: unknown): unknown {
  if (input === null || input === undefined) return null;
  if (typeof input === 'number') return Object.is(input, -0) ? 0 : input;
  if (typeof input === 'string' || typeof input === 'boolean') return input;
  if (Array.isArray(input)) return input.map((item) => normalizeForCanonical(item));
  if (typeof input === 'object') {
    const source = input as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      out[key] = normalizeForCanonical(source[key]);
    }
    return out;
  }
  return String(input);
}

/** 与 scripts/lib/dvp-observation/run-freeze.mjs 的 canonicalJson 同口径（键排序、数组保序、-0 归一）。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalizeForCanonical(value));
}

export function digestOf(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export function runFreezeEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const raw = String(env?.[RUN_FREEZE_FLAG_ENV] ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on';
}

/** GET /api/runs/:runId/run-freeze（可选 api 前缀）；其余方法/路径不匹配。 */
export function matchRunFreezeRoute(method: string, segments: readonly string[]): { runId: string } | null {
  if (method !== 'GET') return null;
  const parts = segments[0] === 'api' ? segments.slice(1) : segments;
  if (parts.length !== 3 || parts[0] !== 'runs' || parts[2] !== 'run-freeze') return null;
  const runId = parts[1];
  if (typeof runId !== 'string' || runId.trim() === '') return null;
  return { runId };
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const strOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const boolOrNull = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null);
const numOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

function isWithinPath(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** 解析真实路径并确认仍位于受信工作区内（拒绝符号链接越界）；根不存在返回 null。 */
function realPathWithin(root: string, target: string): string | null {
  try {
    const realRoot = realpathSync(root);
    const realTarget = realpathSync(target);
    if (!isWithinPath(realRoot, realTarget)) return null;
    return realTarget;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
}

function projectFormationSteps(value: unknown) {
  if (!Array.isArray(value)) return null;
  return value.map((raw) => {
    const step = asRecord(raw);
    return {
      stepId: strOrNull(step.stepId),
      roleId: strOrNull(step.roleId),
      state: strOrNull(step.state),
      runId: strOrNull(step.runId),
      lastReason: strOrNull(step.lastReason),
    };
  });
}

/** 冻结记录绑定的逐项核验：绑定缺失/非法也拒绝；返回原因码（不含任何其他项目取值）。 */
function bindingMismatchReasons(freeze: Record<string, unknown>, expected: Record<string, string>): string[] {
  const raw = freeze.binding;
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return ['BINDING_MISSING'];
  }
  const binding = raw as Record<string, unknown>;
  const reasons: string[] = [];
  for (const field of BINDING_FIELDS) {
    const wanted = expected[field];
    const actual = binding[field];
    if (!isSafeIdentifier(actual)) {
      reasons.push(`BINDING_INVALID:${field}`);
      continue;
    }
    if (actual !== wanted) reasons.push(BINDING_MISMATCH[field]);
  }
  return reasons;
}

/** 只投影允许元数据：七维白名单字段 + 绑定标识 + 缺项原因码 + 时间轴摘要；额外字段（绝对路径/可疑值）一律不出现。 */
function projectFreeze(parsed: Record<string, unknown>): Record<string, unknown> {
  const rawDims = asRecord(parsed.dimensions);
  const dims = rawDims;
  const app = asRecord(dims.app);
  const knowledge = asRecord(dims.knowledge);
  const roles = asRecord(dims.roles);
  const model = asRecord(dims.model);
  const input = asRecord(dims.input);
  const formation = asRecord(dims.formation);
  const timeline = asRecord(dims.timeline);
  const binding = asRecord(parsed.binding);

  const roleItems = Array.isArray(roles.items)
    ? roles.items.map((raw) => {
      const role = asRecord(raw);
      return {
        roleId: strOrNull(role.roleId),
        version: strOrNull(role.version),
        guidanceDigest: strOrNull(role.guidanceDigest),
      };
    })
    : [];
  const inputFiles = Array.isArray(input.files)
    ? input.files.map((raw) => {
      const file = asRecord(raw);
      return { path: strOrNull(file.path), sha256: strOrNull(file.sha256) };
    })
    : null;
  const formationSteps = projectFormationSteps(formation.steps);
  const timelineSteps = Array.isArray(timeline.steps)
    ? timeline.steps.map((raw) => {
      const step = asRecord(raw);
      return {
        stepId: strOrNull(step.stepId),
        startedAt: strOrNull(step.startedAt),
        endedAt: strOrNull(step.endedAt),
        terminal: strOrNull(step.terminal),
      };
    })
    : null;
  const missingFields: Array<{ field: string; reason: string }> = [];
  if (Array.isArray(parsed.nulls)) {
    for (const raw of parsed.nulls) {
      const item = asRecord(raw);
      const field = strOrNull(item.field);
      const reason = strOrNull(item.reason);
      if (field && reason) missingFields.push({ field, reason });
    }
  }
  // 七维缺键/无原因 null/非法形状必须显式缺项原因，不得误判 complete。
  for (const dimension of FREEZE_DIMENSIONS) {
    if (!(dimension in dims)) {
      missingFields.push({ field: dimension, reason: 'FREEZE_DIMENSION_MISSING' });
      continue;
    }
    const value = dims[dimension];
    if (value === null) {
      const reasoned = missingFields.some((entry) => entry.field === dimension || entry.field.startsWith(`${dimension}.`));
      if (!reasoned) missingFields.push({ field: dimension, reason: 'FREEZE_DIMENSION_NULL_UNREASONED' });
    } else if (typeof value !== 'object' || Array.isArray(value)) {
      missingFields.push({ field: dimension, reason: 'FREEZE_DIMENSION_INVALID' });
    }
  }

  const done: Array<string | null> = [];
  const running: Array<string | null> = [];
  const pending: Array<string | null> = [];
  for (const step of formationSteps ?? []) {
    const state = String(step.state ?? '').toUpperCase();
    if (state === 'DONE' || state === 'COMPLETED') done.push(step.stepId);
    else if (state === 'RUNNING') running.push(step.stepId);
    else pending.push(step.stepId);
  }

  return {
    schemaVersion: FREEZE_SCHEMA_VERSION,
    frozenAt: strOrNull(parsed.frozenAt),
    digest: String(parsed.digest).toLowerCase(),
    binding: {
      tenantId: strOrNull(binding.tenantId),
      projectId: strOrNull(binding.projectId),
      runId: strOrNull(binding.runId),
      roundId: strOrNull(binding.roundId),
    },
    complete: missingFields.length === 0,
    missingFields,
    evidenceScope: {
      kind: 'OBSERVATION_ONLY',
      formalUsability: 'NOT_DETERMINED_BY_FREEZE',
      note: '冻结包是只读环境复现证据，不代表运行已完成、已评分或正式可用。',
    },
    dimensions: {
      app: { version: strOrNull(app.version), commit: strOrNull(app.commit), dirty: boolOrNull(app.dirty) },
      knowledge: {
        manifestPath: strOrNull(knowledge.manifestPath),
        manifestDigest: strOrNull(knowledge.manifestDigest),
        guidanceDigest: strOrNull(knowledge.guidanceDigest),
      },
      roles: { digest: strOrNull(roles.digest), items: roleItems },
      model: { modelId: strOrNull(model.modelId), policyVersion: strOrNull(model.policyVersion) },
      input: {
        files: inputFiles,
        paramsDigest: strOrNull(input.paramsDigest),
        contentDigest: strOrNull(input.contentDigest),
      },
      formation: { steps: formationSteps },
      timeline: {
        runStartedAt: strOrNull(timeline.runStartedAt),
        lastUsableAt: strOrNull(timeline.lastUsableAt),
        steps: timelineSteps,
        workerTimeoutMin: numOrNull(timeline.workerTimeoutMin),
        concurrency: numOrNull(timeline.concurrency),
        gateMode: strOrNull(timeline.gateMode),
        autoCuration: boolOrNull(timeline.autoCuration),
      },
    },
    timelineSummary: {
      done,
      running,
      pending,
      lastUsableAt: strOrNull(timeline.lastUsableAt),
      workerTimeoutMin: numOrNull(timeline.workerTimeoutMin),
      concurrency: numOrNull(timeline.concurrency),
    },
  };
}

const notFrozen = (runId: string, reason: string, gate: 'on' | 'off'): RunFreezeRouteResponse => ({
  status: 200,
  body: { ok: true, readOnly: true, gate, runId, state: 'NOT_FROZEN', reason, freeze: null },
});

const freezeIncomplete = (detail: string): RunFreezeRouteResponse => ({
  status: 409,
  body: { ok: false, code: 'FREEZE_INCOMPLETE', detail },
});

const notAssociated = (runId: string, reasons: readonly string[]): RunFreezeRouteResponse => ({
  status: 404,
  body: {
    ok: false,
    readOnly: true,
    code: 'RUN_FREEZE_NOT_ASSOCIATED',
    runId,
    detail: '冻结记录与已授权 run 的租户/项目/run/round 强绑定不一致或缺失；拒绝返回任何内容。',
    reasons: [...reasons],
  },
});

interface ValidatedFreeze {
  freeze: Record<string, unknown>;
  error: string | null;
}

/** 校验冻结包完整性（自摘要覆盖 binding + dimensions；文件名与摘要一致），不校验绑定归属。 */
function validateFreezeFile(filePath: string, fileName: string): ValidatedFreeze {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return { freeze: {}, error: '冻结包不可解析' };
  }
  const freeze = asRecord(parsed);
  if (freeze.schemaVersion !== FREEZE_SCHEMA_VERSION) return { freeze: {}, error: '冻结包版本非法' };
  if (!isSha256(freeze.digest)) return { freeze: {}, error: '冻结包摘要字段非法' };
  const declaredDigest = freeze.digest.toLowerCase();
  if (`${declaredDigest}.json` !== fileName.toLowerCase()) return { freeze: {}, error: '冻结包文件名与摘要不一致' };
  if (freeze.dimensions === null || typeof freeze.dimensions !== 'object' || Array.isArray(freeze.dimensions)) {
    return { freeze: {}, error: '冻结维度缺失或非法' };
  }
  const recomputed = digestOf({
    schemaVersion: FREEZE_SCHEMA_VERSION,
    binding: freeze.binding ?? null,
    dimensions: freeze.dimensions,
  });
  if (recomputed !== declaredDigest) return { freeze: {}, error: '冻结包摘要不一致（疑似篡改）' };
  return { freeze, error: null };
}

interface Candidate {
  roundDir: string;
  fileName: string;
  freeze: Record<string, unknown>;
}

/** 处理冻结运行证据只读查询；未命中返回 null（交由后续路由/404）。 */
export function handleRunFreezeRequest(
  deps: RunFreezeRouteDeps,
  request: RunFreezeRouteRequest,
): RunFreezeRouteResponse | null {
  const matched = matchRunFreezeRoute(request.method, request.segments);
  if (matched === null) return null;
  const context = deps.authorizeRun(matched.runId);
  const env = deps.env ?? process.env;
  if (!runFreezeEnabled(env)) return notFrozen(matched.runId, 'DVP_RUN_FREEZE_DISABLED', 'off');

  if (context.runId !== matched.runId) {
    throw new Error('RUN_FREEZE_AUTHORIZATION_CONTEXT_MISMATCH');
  }
  const tenantId = isSafeIdentifier(context.tenantId) ? context.tenantId : null;
  const projectId = isSafeIdentifier(context.projectId) ? context.projectId : null;
  if (tenantId === null || projectId === null) {
    return {
      status: 403,
      body: {
        ok: false,
        readOnly: true,
        code: 'RUN_FREEZE_RUN_UNBOUND',
        runId: matched.runId,
        detail: '已授权 run 缺服务端可信的租户/项目关联，拒绝按请求自报定位冻结记录。',
      },
    };
  }
  const trustedRoundId = isSafeIdentifier(context.roundId) ? context.roundId : null;
  if (trustedRoundId === null) {
    return {
      status: 403,
      body: {
        ok: false,
        readOnly: true,
        code: 'RUN_FREEZE_ROUND_UNBOUND',
        runId: matched.runId,
        detail: '已授权 run 无可信 round 关联（RunRecord.context.roundId 缺失或非法），拒绝按请求自报 round 定位冻结记录。',
      },
    };
  }
  const rawWorkspaceRoot = typeof context.workspaceRoot === 'string' ? context.workspaceRoot.trim() : '';
  if (rawWorkspaceRoot === '' || !isAbsolute(rawWorkspaceRoot)) {
    return {
      status: 503,
      body: {
        ok: false,
        code: 'RUN_FREEZE_PATH_UNAVAILABLE',
        detail: '控制面缺该 run 的可信项目工作区路径（RunRecord.workspace.directory/executionDirectory）；'
          + '冻结记录须绑定 projectId/tenantId/runId/roundId 并写入 <workspaceDir>/4-DVP/freeze/<roundId>。',
        upstream: {
          binding: 'buildRunFreezeBinding',
          collect: 'collectRunFreeze',
          write: 'writeRunFreeze',
          contact: RUN_FREEZE_UPSTREAM_CONTACT,
        },
      },
    };
  }
  const workspaceRoot = resolve(rawWorkspaceRoot);
  const configuredRoot = typeof env[RUN_FREEZE_ROOT_ENV] === 'string' ? env[RUN_FREEZE_ROOT_ENV]!.trim() : '';
  if (configuredRoot !== '' && !isWithinPath(resolve(configuredRoot), workspaceRoot)) {
    return {
      status: 503,
      body: {
        ok: false,
        code: 'RUN_FREEZE_PATH_UNAVAILABLE',
        detail: `${RUN_FREEZE_ROOT_ENV} 未覆盖已授权 run 的可信项目工作区，拒绝改读配置根下的其他项目冻结记录。`,
        upstream: { contact: RUN_FREEZE_UPSTREAM_CONTACT, env: RUN_FREEZE_ROOT_ENV },
      },
    };
  }

  const roundParam = request.query.get('roundId');
  if (roundParam !== null && roundParam !== '' && !isSafeIdentifier(roundParam)) {
    return {
      status: 400,
      body: {
        ok: false,
        code: 'RUN_FREEZE_ROUND_REQUIRED',
        detail: 'roundId 查询参数必须为安全标识（不是路径）；冻结目录只由已授权 run 的可信工作区与真实关联 round 推导，不接受请求文件路径。',
      },
    };
  }
  const requestedRound = roundParam !== null && roundParam !== '' ? roundParam : null;
  if (requestedRound !== null && requestedRound !== trustedRoundId) {
    return notAssociated(matched.runId, [BINDING_MISMATCH.roundId]);
  }
  const selector = request.query.get('digest');
  if (selector !== null && selector !== '' && !isSha256(selector)) {
    return {
      status: 400,
      body: { ok: false, code: 'RUN_FREEZE_DIGEST_INVALID', detail: 'digest 必须为 64 位十六进制摘要标识。' },
    };
  }

  const freezeBase = join(workspaceRoot, '4-DVP', 'freeze');
  const baseReal = realPathWithin(workspaceRoot, freezeBase);
  if (baseReal === null) return notFrozen(matched.runId, 'FREEZE_ARTIFACT_MISSING', 'on');
  const roundDir = join(freezeBase, trustedRoundId);
  const roundReal = realPathWithin(workspaceRoot, roundDir);
  if (roundReal === null) return notFrozen(matched.runId, 'FREEZE_ARTIFACT_MISSING', 'on');
  try {
    if (!statSync(roundReal).isDirectory()) return notFrozen(matched.runId, 'FREEZE_ARTIFACT_MISSING', 'on');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return notFrozen(matched.runId, 'FREEZE_ARTIFACT_MISSING', 'on');
    throw error;
  }
  let entries: string[];
  try {
    entries = readdirSync(roundReal).filter((name) => FREEZE_FILE_PATTERN.test(name)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') entries = [];
    else throw error;
  }
  if (selector !== null && selector !== '') {
    const wanted = `${selector.toLowerCase()}.json`;
    entries = entries.filter((name) => name.toLowerCase() === wanted);
  }
  if (entries.length === 0) return notFrozen(matched.runId, 'FREEZE_ARTIFACT_MISSING', 'on');

  const matching: Array<Candidate & { freeze: Record<string, unknown> }> = [];
  const mismatchReasons = new Set<string>();
  for (const fileName of entries) {
    const filePath = join(roundReal, fileName);
    const fileReal = realPathWithin(workspaceRoot, filePath);
    if (fileReal === null) return freezeIncomplete('冻结包路径越界（疑似符号链接）');
    const validated = validateFreezeFile(fileReal, fileName);
    if (validated.error !== null) return freezeIncomplete(validated.error);
    const candidate: Candidate = { roundDir: trustedRoundId, fileName, freeze: validated.freeze };
    const reasons = bindingMismatchReasons(validated.freeze, {
      tenantId,
      projectId,
      runId: matched.runId,
      roundId: trustedRoundId,
    });
    if (reasons.length > 0) {
      for (const reason of reasons) mismatchReasons.add(reason);
      continue;
    }
    matching.push(candidate);
  }
  if (matching.length === 0) {
    return notAssociated(matched.runId, [...mismatchReasons].sort());
  }
  if (matching.length > 1) {
    return {
      status: 400,
      body: {
        ok: false,
        code: 'RUN_FREEZE_DIGEST_REQUIRED',
        detail: '该 run 关联 round 存在多个冻结包；请用 digest 查询参数选择确切摘要，不按文件时间猜测。',
      },
    };
  }

  const chosen = matching[0];
  return {
    status: 200,
    body: {
      ok: true,
      readOnly: true,
      gate: 'on',
      runId: matched.runId,
      state: 'FROZEN',
      reason: null,
      freeze: projectFreeze(chosen.freeze),
    },
  };
}
