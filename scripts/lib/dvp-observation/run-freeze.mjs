/** EL-01 冻结运行证据：七维采集（应用/知识/岗位/模型/输入/队形/时间轴）、规范化 JSON、
 *  自摘要与比对。缺失字段显式为 null 并带原因码；截断、篡改、指导语与知识包摘要不一致、
 *  模型标识缺失时冻结失败（FREEZE_INCOMPLETE）。本模块只读采集与落盘冻结包，不写生产库、不改产品行为。 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { codedError, errorCodeOf } from '../dvp-learning-round/errors.mjs';

export const FREEZE_SCHEMA_VERSION = 'run-freeze/v1';
export const FREEZE_DIMENSIONS = ['app', 'knowledge', 'roles', 'model', 'input', 'formation', 'timeline'];
export const FREEZE_CONFLICT_CODE = 'FREEZE_IMMUTABLE_CONFLICT';
export const FREEZE_BINDING_VERSION = 'run-freeze-binding/v1';
export const FREEZE_BINDING_FIELDS = ['tenantId', 'projectId', 'runId', 'roundId'];
export const FREEZE_BINDING_MISMATCH = {
  tenantId: 'TENANT_MISMATCH',
  projectId: 'PROJECT_MISMATCH',
  runId: 'RUN_MISMATCH',
  roundId: 'ROUND_MISMATCH',
};
const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isSafeIdentifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && SAFE_IDENTIFIER.test(value) && !value.includes('..');
}

/** 稳定接点：构造/校验冻结记录的强绑定（租户/项目/run/round）。
 *  上游 project.mjs 必须在 collectRunFreeze 前用可信上下文调用本函数；缺项或非法抛 FREEZE_INCOMPLETE。 */
export function buildRunFreezeBinding(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw codedError('FREEZE_INCOMPLETE', '冻结绑定缺失（FREEZE_BINDING_MISSING）');
  }
  const binding = {};
  for (const field of FREEZE_BINDING_FIELDS) {
    const raw = typeof input[field] === 'string' ? input[field].trim() : '';
    if (!isSafeIdentifier(raw)) {
      throw codedError('FREEZE_INCOMPLETE', `冻结绑定缺失或非法（FREEZE_BINDING_INVALID:${field}）`);
    }
    binding[field] = raw;
  }
  return binding;
}

/** 稳定接点：把冻结记录的绑定与已授权 run 的可信上下文逐项比对（tenant/project/run/round）。
 *  expected 中缺省的字段跳过比对；实际绑定缺失直接拒绝。 */
export function verifyRunFreezeBinding(freeze, expected = {}) {
  const actual = freeze?.binding;
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) {
    return { ok: false, reasons: ['BINDING_MISSING'] };
  }
  const reasons = [];
  for (const field of FREEZE_BINDING_FIELDS) {
    const wanted = expected?.[field];
    if (wanted === undefined) continue;
    if (!isSafeIdentifier(wanted)) {
      reasons.push(`${FREEZE_BINDING_MISMATCH[field]}_EXPECTED_INVALID`);
      continue;
    }
    if (actual[field] !== wanted) reasons.push(FREEZE_BINDING_MISMATCH[field]);
  }
  return { ok: reasons.length === 0, reasons };
}

/** 七维完整性与缺项原因：显式 nulls 原因码 + 缺键/无原因 null/非法形状的诊断，
 *  缺键不得误判为 complete。 */
export function freezeCompleteness(freeze) {
  const missingFields = [];
  const nulls = Array.isArray(freeze?.nulls) ? freeze.nulls : [];
  for (const entry of nulls) {
    if (entry && typeof entry.field === 'string' && entry.field && typeof entry.reason === 'string' && entry.reason) {
      missingFields.push({ field: entry.field, reason: entry.reason });
    }
  }
  const dims = freeze?.dimensions && typeof freeze.dimensions === 'object' && !Array.isArray(freeze.dimensions)
    ? freeze.dimensions
    : {};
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
  return { complete: missingFields.length === 0, missingFields };
}

/** 开关 DVP_RUN_FREEZE 默认关；关闭时不改变既有生成/评分行为。 */
export function runFreezeEnabled(env = process.env) {
  const raw = String(env?.DVP_RUN_FREEZE ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on';
}

function isSha256(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
}

function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}

/** 规范化 JSON：对象键按码点排序、数组保持顺序、undefined 键丢弃、-0 归一为 0；输出稳定可复算。 */
export function canonicalJson(value) {
  const normalize = (input) => {
    if (input === null || input === undefined) return null;
    if (typeof input === 'number') return Object.is(input, -0) ? 0 : input;
    if (typeof input === 'string' || typeof input === 'boolean') return input;
    if (Array.isArray(input)) return input.map((item) => normalize(item));
    if (typeof input === 'object') {
      const out = {};
      for (const key of Object.keys(input).sort()) {
        const child = normalize(input[key]);
        if (child !== undefined) out[key] = child;
      }
      return out;
    }
    return String(input);
  };
  return JSON.stringify(normalize(value));
}

export function digestOf(value) {
  return sha256Hex(canonicalJson(value));
}

/** 相对路径约束：冻结包只记录工作区相对路径，拒绝机器绝对路径与 .. 越界。 */
export function isRelativeSafePath(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/') || value.startsWith('\\')) return false;
  return !value.split(/[\\/]/).some((segment) => segment === '..');
}

function pushNull(nulls, field, reason) {
  nulls.push({ field, reason });
}

/** 岗位指导语摘要：给定 roles 计算稳定摘要（只含 roleId/version/guidanceDigest，不含自由文本原文）。 */
export function guidanceDigestOf(roles) {
  const items = (Array.isArray(roles) ? roles : [])
    .map((role) => ({
      roleId: typeof role?.roleId === 'string' ? role.roleId : null,
      version: typeof role?.version === 'string' ? role.version : null,
      guidanceDigest: isSha256(role?.guidanceDigest)
        ? role.guidanceDigest.toLowerCase()
        : (typeof role?.guidance === 'string' ? sha256Hex(role.guidance) : null),
    }))
    .sort((left, right) => String(left.roleId).localeCompare(String(right.roleId)));
  return digestOf(items);
}

function normalizeApp(app, nulls) {
  if (!app || typeof app !== 'object') throw codedError('FREEZE_INCOMPLETE', 'app 维度缺失');
  const version = typeof app.version === 'string' && app.version.trim() ? app.version.trim() : null;
  const commit = typeof app.commit === 'string' && app.commit.trim() ? app.commit.trim() : null;
  if (!version) throw codedError('FREEZE_INCOMPLETE', '应用版本缺失（APP_VERSION_MISSING）');
  if (!commit) throw codedError('FREEZE_INCOMPLETE', '提交标识缺失（APP_COMMIT_MISSING）');
  if (typeof app.dirty !== 'boolean') pushNull(nulls, 'dirty', 'APP_DIRTY_UNKNOWN');
  return { version, commit, dirty: typeof app.dirty === 'boolean' ? app.dirty : null };
}

function normalizeKnowledge(knowledge, roles, nulls) {
  if (!knowledge || typeof knowledge !== 'object') throw codedError('FREEZE_INCOMPLETE', 'knowledge 维度缺失');
  if (!isSha256(knowledge.manifestDigest)) {
    throw codedError('FREEZE_INCOMPLETE', '知识包 manifest 摘要缺失或非法（KNOWLEDGE_MANIFEST_MISSING）');
  }
  const manifestDigest = knowledge.manifestDigest.toLowerCase();
  const rolesDigest = guidanceDigestOf(roles);
  if (knowledge.guidanceDigest !== undefined && knowledge.guidanceDigest !== null) {
    if (!isSha256(knowledge.guidanceDigest) || knowledge.guidanceDigest.toLowerCase() !== rolesDigest) {
      throw codedError('FREEZE_INCOMPLETE', '指导语摘要与知识包摘要不一致（GUIDANCE_DIGEST_MISMATCH）');
    }
  }
  if (knowledge.manifestPath !== undefined && !isRelativeSafePath(knowledge.manifestPath)) {
    throw codedError('FREEZE_INCOMPLETE', '知识包路径必须为工作区相对路径');
  }
  if (knowledge.manifestPath === undefined) pushNull(nulls, 'manifestPath', 'KNOWLEDGE_PATH_OMITTED');
  return {
    manifestPath: knowledge.manifestPath ?? null,
    manifestDigest,
    guidanceDigest: rolesDigest,
  };
}

function normalizeRoles(roles, nulls) {
  if (!Array.isArray(roles) || roles.length === 0) {
    pushNull(nulls, 'roles', 'ROLES_MISSING');
    return { items: [], digest: guidanceDigestOf([]) };
  }
  const items = roles
    .map((role) => {
      const roleId = typeof role?.roleId === 'string' && role.roleId.trim() ? role.roleId.trim() : null;
      if (!roleId) {
        pushNull(nulls, 'roles[].roleId', 'ROLE_ID_MISSING');
        return null;
      }
      const guidanceDigest = isSha256(role.guidanceDigest)
        ? role.guidanceDigest.toLowerCase()
        : (typeof role.guidance === 'string' && role.guidance.length > 0 ? sha256Hex(role.guidance) : null);
      if (!guidanceDigest) pushNull(nulls, `roles[${roleId}].guidanceDigest`, 'ROLE_GUIDANCE_MISSING');
      // 出参不得带指导语原文，只留摘要。
      return {
        roleId,
        version: typeof role.version === 'string' && role.version.trim() ? role.version.trim() : null,
        guidanceDigest,
      };
    })
    .filter(Boolean)
    .sort((left, right) => left.roleId.localeCompare(right.roleId));
  return { items, digest: guidanceDigestOf(items) };
}

function normalizeModel(model, nulls) {
  if (!model || typeof model !== 'object') throw codedError('FREEZE_INCOMPLETE', '模型维度缺失（MODEL_ID_MISSING）');
  const modelId = typeof model.modelId === 'string' && model.modelId.trim() ? model.modelId.trim() : null;
  const policyVersion = typeof model.policyVersion === 'string' && model.policyVersion.trim() ? model.policyVersion.trim() : null;
  if (!modelId) throw codedError('FREEZE_INCOMPLETE', '模型标识缺失（MODEL_ID_MISSING）');
  if (!policyVersion) pushNull(nulls, 'policyVersion', 'MODEL_POLICY_VERSION_MISSING');
  // 不记录密钥：即使调用方误传也一律剔除。
  return { modelId, policyVersion };
}

function normalizeInput(input, nulls) {
  if (!input || typeof input !== 'object') {
    pushNull(nulls, 'input', 'INPUT_MISSING');
    return { files: null, paramsDigest: null, contentDigest: digestOf({ files: [], paramsDigest: null }) };
  }
  if (input.truncated === true) throw codedError('FREEZE_INCOMPLETE', '输入被截断（INPUT_TRUNCATED）');
  let files = null;
  if (Array.isArray(input.files)) {
    files = input.files.map((file, index) => {
      const path = typeof file?.path === 'string' ? file.path : null;
      if (!isRelativeSafePath(path)) throw codedError('FREEZE_INCOMPLETE', `输入文件路径非法（INPUT_PATH_INVALID:${index}）`);
      if (!isSha256(file?.sha256)) throw codedError('FREEZE_INCOMPLETE', `输入文件摘要缺失或非法（INPUT_DIGEST_INVALID:${path}）`);
      return { path, sha256: file.sha256.toLowerCase() };
    });
    files.sort((left, right) => left.path.localeCompare(right.path));
  } else {
    pushNull(nulls, 'files', 'INPUT_FILES_MISSING');
  }
  const paramsDigest = isSha256(input.paramsDigest) ? input.paramsDigest.toLowerCase() : null;
  if (!paramsDigest) pushNull(nulls, 'paramsDigest', 'INPUT_PARAMS_DIGEST_MISSING');
  const contentDigest = digestOf({ files, paramsDigest });
  if (input.expectedDigest !== undefined && input.expectedDigest !== null) {
    if (!isSha256(input.expectedDigest)) throw codedError('FREEZE_INCOMPLETE', '期望输入摘要非法（INPUT_EXPECTED_DIGEST_INVALID）');
    if (input.expectedDigest.toLowerCase() !== contentDigest) {
      throw codedError('FREEZE_INCOMPLETE', '输入被篡改（INPUT_TAMPERED）');
    }
  }
  return { files, paramsDigest, contentDigest };
}

function normalizeFormation(formation, nulls) {
  if (!formation || !Array.isArray(formation.steps)) {
    pushNull(nulls, 'steps', 'FORMATION_VIEW_MISSING');
    return { steps: null };
  }
  const steps = formation.steps.map((step) => ({
    stepId: step?.stepId ?? null,
    roleId: step?.roleId ?? null,
    state: step?.state ?? null,
    runId: step?.runId ?? null,
    lastReason: step?.lastReason ?? null,
  }));
  return { steps };
}

function normalizeTimeline(timeline, nulls) {
  if (!timeline || typeof timeline !== 'object') {
    pushNull(nulls, 'timeline', 'TIMELINE_MISSING');
    return null;
  }
  const runStartedAt = typeof timeline.runStartedAt === 'string' && timeline.runStartedAt.trim() ? timeline.runStartedAt : null;
  if (!runStartedAt) pushNull(nulls, 'runStartedAt', 'RUN_STARTED_AT_MISSING');
  const numericOrNull = (field) => {
    const value = timeline[field];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    pushNull(nulls, field, `${String(field).toUpperCase()}_MISSING`);
    return null;
  };
  if (typeof timeline.gateMode !== 'string') pushNull(nulls, 'gateMode', 'GATE_MODE_MISSING');
  if (typeof timeline.autoCuration !== 'boolean') pushNull(nulls, 'autoCuration', 'AUTO_CURATION_MISSING');
  const steps = Array.isArray(timeline.steps)
    ? timeline.steps.map((step) => ({
      stepId: step?.stepId ?? null,
      startedAt: step?.startedAt ?? null,
      endedAt: step?.endedAt ?? null,
      terminal: typeof step?.terminal === 'string' ? step.terminal : null,
    }))
    : null;
  if (steps === null) pushNull(nulls, 'steps', 'TIMELINE_STEPS_MISSING');
  return {
    runStartedAt,
    lastUsableAt: typeof timeline.lastUsableAt === 'string' ? timeline.lastUsableAt : null,
    steps,
    workerTimeoutMin: numericOrNull('workerTimeoutMin'),
    concurrency: numericOrNull('concurrency'),
    gateMode: typeof timeline.gateMode === 'string' ? timeline.gateMode : null,
    autoCuration: typeof timeline.autoCuration === 'boolean' ? timeline.autoCuration : null,
  };
}

/** 七维采集并计算自摘要；同一输入连续两次采集摘要一致（frozenAt 不入摘要）。
 *  binding 可从 options.binding 或 input.binding 传入，必须是可信上下文构造的 {tenantId, projectId, runId, roundId}；
 *  绑定进入摘要，改变绑定即改变摘要。 */
export function collectRunFreeze(input, { now = new Date().toISOString(), binding } = {}) {
  if (!input || typeof input !== 'object') throw codedError('FREEZE_INCOMPLETE', '冻结输入缺失');
  const normalizedBinding = buildRunFreezeBinding(binding ?? input.binding);
  const nulls = [];
  const app = normalizeApp(input.app, nulls);
  const roles = normalizeRoles(input.roles, nulls);
  const knowledge = normalizeKnowledge(input.knowledge, input.roles, nulls);
  const model = normalizeModel(input.model, nulls);
  const inputDim = normalizeInput(input.input, nulls);
  const formation = normalizeFormation(input.formation, nulls);
  const timeline = normalizeTimeline(input.timeline, nulls);
  const dimensions = {
    app,
    knowledge,
    roles,
    model,
    input: inputDim,
    formation,
    timeline,
  };
  for (const dimension of FREEZE_DIMENSIONS) {
    if (!(dimension in dimensions) || dimensions[dimension] === undefined) {
      dimensions[dimension] = null;
      pushNull(nulls, dimension, `FREEZE_DIMENSION_MISSING:${dimension}`);
    }
  }
  if (Array.isArray(formation.steps) && formation.steps.length > 0) {
    const bound = formation.steps.some((step) => step?.runId === normalizedBinding.runId);
    if (!bound) throw codedError('FREEZE_INCOMPLETE', '绑定 runId 不在队形步骤中（FREEZE_BINDING_RUN_NOT_IN_FORMATION）');
  } else {
    pushNull(nulls, 'binding.runId', 'FREEZE_BINDING_RUN_UNVERIFIED');
  }
  const digest = digestOf({ schemaVersion: FREEZE_SCHEMA_VERSION, binding: normalizedBinding, dimensions });
  return {
    schemaVersion: FREEZE_SCHEMA_VERSION,
    frozenAt: now,
    binding: normalizedBinding,
    digest,
    nulls,
    dimensions,
  };
}

/** 可比对判定：两包摘要一致才算同一冻结；否则给出逐维差异（不补算、不改写）。 */
export function compareRunFreeze(left, right) {
  const digestA = left?.digest ?? null;
  const digestB = right?.digest ?? null;
  const differences = [];
  for (const dimension of FREEZE_DIMENSIONS) {
    const a = canonicalJson(left?.dimensions?.[dimension] ?? null);
    const b = canonicalJson(right?.dimensions?.[dimension] ?? null);
    if (a !== b) differences.push(dimension);
  }
  return { same: digestA !== null && digestA === digestB && differences.length === 0, digestA, digestB, differences };
}

/** 输出目录必须落在 <workspace>/4-DVP/freeze/<binding.roundId>，拒绝 .. 与错 round 写入。 */
function assertFreezeOutDir(outDir, roundId) {
  if (typeof outDir !== 'string' || outDir.trim() === '') {
    throw codedError('FREEZE_INCOMPLETE', '冻结输出目录缺失（FREEZE_OUTDIR_MISSING）');
  }
  const parts = outDir.replace(/\\/g, '/').replace(/\/+$/, '').split('/');
  if (parts.some((part) => part === '..' || part === '.')) {
    throw codedError('FREEZE_INCOMPLETE', '冻结输出目录非法（FREEZE_OUTDIR_INVALID）');
  }
  const tail = parts.slice(-3);
  if (tail.length !== 3 || tail[0] !== '4-DVP' || tail[1] !== 'freeze' || tail[2] !== roundId) {
    throw codedError('FREEZE_INCOMPLETE', `冻结输出目录与绑定 round 不一致（FREEZE_OUTDIR_MISMATCH:${roundId}）`);
  }
}

/** 写入不可变冻结包：同输入重复冻结返回已有文件，不覆盖；不同摘要另存新文件。
 *  写入前校验强绑定、七维键齐全、自摘要与输出目录一致，防止错绑/越界/缺维误写。 */
export function writeRunFreeze({ freeze, outDir }) {
  if (!freeze || !isSha256(freeze.digest)) throw codedError('FREEZE_INCOMPLETE', '冻结包摘要非法');
  if (freeze.schemaVersion !== FREEZE_SCHEMA_VERSION) throw codedError('FREEZE_INCOMPLETE', '冻结包版本非法');
  const binding = buildRunFreezeBinding(freeze.binding);
  const dimensions = freeze.dimensions;
  if (!dimensions || typeof dimensions !== 'object' || Array.isArray(dimensions)) {
    throw codedError('FREEZE_INCOMPLETE', '冻结维度缺失或非法');
  }
  for (const dimension of FREEZE_DIMENSIONS) {
    if (!(dimension in dimensions)) {
      throw codedError('FREEZE_INCOMPLETE', `冻结维度缺键（FREEZE_DIMENSION_MISSING:${dimension}）`);
    }
  }
  const recomputed = digestOf({ schemaVersion: FREEZE_SCHEMA_VERSION, binding, dimensions });
  if (recomputed !== freeze.digest.toLowerCase()) throw codedError('FREEZE_INCOMPLETE', '冻结包摘要不一致');
  assertFreezeOutDir(outDir, binding.roundId);
  mkdirSync(outDir, { recursive: true });
  const target = join(outDir, `${freeze.digest}.json`);
  if (existsSync(target)) {
    let existing;
    try {
      existing = JSON.parse(readFileSync(target, 'utf8'));
    } catch {
      throw codedError(FREEZE_CONFLICT_CODE, '已有冻结包不可解析');
    }
    if (existing?.digest !== freeze.digest) throw codedError(FREEZE_CONFLICT_CODE, '已有冻结包摘要不一致');
    if (canonicalJson(existing?.binding ?? null) !== canonicalJson(binding)) {
      throw codedError(FREEZE_CONFLICT_CODE, '已有冻结包绑定不一致');
    }
    return { path: target, digest: freeze.digest, existed: true };
  }
  writeFileSync(target, `${JSON.stringify(freeze, null, 2)}\n`, { flag: 'wx' });
  return { path: target, digest: freeze.digest, existed: false };
}

/** 读取冻结包并核对自摘要与绑定；篡改、缺绑定或自摘要不符拒绝。 */
export function readRunFreeze(path) {
  let freeze;
  try {
    freeze = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw codedError('FREEZE_INCOMPLETE', `冻结包不可解析：${errorCodeOf(error)}`);
  }
  if (freeze?.schemaVersion !== FREEZE_SCHEMA_VERSION || !isSha256(freeze?.digest)) {
    throw codedError('FREEZE_INCOMPLETE', '冻结包版本或摘要字段非法');
  }
  let binding;
  try {
    binding = buildRunFreezeBinding(freeze.binding);
  } catch {
    throw codedError('FREEZE_INCOMPLETE', '冻结包绑定缺失或非法（FREEZE_BINDING_MISSING）');
  }
  if (!freeze.dimensions || typeof freeze.dimensions !== 'object' || Array.isArray(freeze.dimensions)) {
    throw codedError('FREEZE_INCOMPLETE', '冻结维度缺失或非法');
  }
  const recomputed = digestOf({ schemaVersion: FREEZE_SCHEMA_VERSION, binding, dimensions: freeze.dimensions });
  if (recomputed !== freeze.digest.toLowerCase()) throw codedError('FREEZE_INCOMPLETE', '冻结包摘要不一致（疑似篡改）');
  return freeze;
}

/** 冻结包离线时间轴视图：已完成/运行中/待办步骤与最后可用时间。 */
export function timelineSummary(freeze) {
  const steps = Array.isArray(freeze?.dimensions?.formation?.steps) ? freeze.dimensions.formation.steps : [];
  const done = [];
  const running = [];
  const pending = [];
  for (const step of steps) {
    const state = String(step?.state ?? '').toUpperCase();
    if (state === 'DONE' || state === 'COMPLETED') done.push(step.stepId);
    else if (state === 'RUNNING') running.push(step.stepId);
    else pending.push(step.stepId);
  }
  return {
    done,
    running,
    pending,
    lastUsableAt: freeze?.dimensions?.timeline?.lastUsableAt ?? null,
    workerTimeoutMin: freeze?.dimensions?.timeline?.workerTimeoutMin ?? null,
    concurrency: freeze?.dimensions?.timeline?.concurrency ?? null,
  };
}
