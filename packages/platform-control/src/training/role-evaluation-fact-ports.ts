/** W5B 独立事实账本的五口只读投影：FREEZE / BIND / TERMINAL / SCORE / SAFETY 五类事实
 *  只追加（直接复用 A2 role-evaluation-fact-store.ts 的类型并 re-export，不重复声明）。
 *  投影严格同域：查询必须带完整四元域；坏行、缺失、重复、跨域、错臂、序号断档一律拒绝
 *  （fail-closed）。实际试次由 BIND + TERMINAL + 独立 SCORE 合并；评分回执只投首试。
 *  TERMINAL 的 outcome 映射：SUCCEEDED→SUCCEEDED、FAILED→FAILED、CANCELLED→CANCELLED、
 *  UNKNOWN→UNKNOWN；非 SUCCEEDED 一律 technicalFailure=true，失败保留分母不剔除。 */
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';
import { canonicalJson } from './preregistration.js';
import type { ClinicalSafetyGate } from './paired-analysis.js';
import type {
  ActualArmSnapshotFact,
  ActualArmSnapshotsPort,
  ActualAttemptFact,
  ActualAttemptsPort,
  ActualAttemptsQuery,
  ActualContaminationClusterFact,
  ActualContaminationClustersPort,
  ActualScoringReceiptFact,
  ActualScoringReceiptsPort,
  ActualSafetyGatePort,
} from './role-evaluation-gate.js';
import type {
  EvaluationFact,
  EvaluationFactKind,
  EvaluationFactScope,
  EvaluationFactStore,
} from './role-evaluation-fact-store.js';
export type {
  EvaluationFact,
  EvaluationFactKind,
  EvaluationFactScope,
  EvaluationFactStore,
} from './role-evaluation-fact-store.js';

export type RunLifecycleState =
  | 'QUEUED' | 'STARTING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN';
export type TerminalRunState = 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN';

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const TERMINAL_STATES: readonly TerminalRunState[] = ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'];

export function isTokenOf(value: unknown): value is string {
  return typeof value === 'string' && TOKEN.test(value);
}
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function isStrictInstant(value: unknown): value is string {
  return typeof value === 'string' && INSTANT.test(value) && Number.isFinite(Date.parse(value));
}
export function sha256Canonical(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}
export function bindKeyOf(sampleId: string, armId: string, attempt: number): string {
  return JSON.stringify([sampleId, armId, attempt]);
}
export function outcomeOfTerminal(state: TerminalRunState): string {
  return state;
}
export function validateScopeShape(scope: unknown): asserts scope is EvaluationFactScope {
  if (!isPlainRecord(scope)) throw new PlatformError('INSUFFICIENT_EVIDENCE', '事实域不是对象');
  for (const field of ['tenantId', 'projectId', 'preregistrationId', 'evaluationSetId'] as const) {
    if (!isTokenOf(scope[field])) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', `事实域字段非法: ${field}`);
    }
  }
}

function fail(message: string): never {
  throw new PlatformError('INSUFFICIENT_EVIDENCE', message);
}

function assertKeys(
  value: Record<string, unknown>, required: readonly string[], optional: readonly string[], label: string,
): void {
  for (const key of required) {
    if (!(key in value)) fail(`${label} 缺字段: ${key}`);
  }
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) fail(`${label} 含未知字段: ${key}`);
  }
}

function readStringArray(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item.trim() !== '' && item === item.trim())) {
    fail(`${label} 必须是去空白非空字符串数组`);
  }
  return Object.freeze([...value]);
}

function readTokenArray(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || !value.every((item) => isTokenOf(item))) {
    fail(`${label} 必须是合法标识数组`);
  }
  return Object.freeze([...value]);
}

function readUnique(values: readonly string[], label: string): void {
  if (new Set(values).size !== values.length) fail(`${label} 含重复项`);
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

export type FactSources = {
  readonly seenIds: readonly string[];
  readonly knownMasterDigests: readonly string[];
  readonly knownAuthors: readonly string[];
};
export type FreezeArmPayload = {
  readonly armId: string;
  readonly kind: string;
  readonly config: Record<string, unknown>;
  readonly snapshotDigest: string;
};
export type FreezeClusterPayload = {
  readonly clusterId: string;
  readonly sampleIds: readonly string[];
  readonly seenIds: readonly string[];
  readonly masterDigests: readonly string[];
  readonly authors: readonly string[];
  readonly independentMasterDigest?: string;
};
export type FreezeStrataLayer = { readonly layer: string; readonly caseIds: readonly string[] };
export type FreezeSample = {
  readonly sourceFamilyId: string;
  readonly caseId: string;
  readonly inputDigest: string;
  readonly template: string;
  readonly scenario: string;
};
export type FreezePayload = {
  readonly scope: EvaluationFactScope;
  readonly frozenDigest: string;
  readonly preregistrationDigest: string;
  readonly sources: FactSources;
  readonly strata: readonly FreezeStrataLayer[];
  readonly samples: readonly FreezeSample[];
  readonly arms: readonly FreezeArmPayload[];
  readonly clusters: readonly FreezeClusterPayload[];
  readonly frozenAt: string;
};
export type BindPayload = {
  readonly scope: EvaluationFactScope;
  readonly preregistrationDigest: string;
  readonly runId: string;
  readonly sampleId: string;
  readonly armId: string;
  readonly attempt: number;
  readonly clusterId: string;
  readonly sourceFamilyId: string;
  readonly inputDigest: string;
  readonly template: string;
  readonly scenario: string;
  readonly armSnapshotDigest: string;
  readonly runConfigDigest: string;
  readonly boundAt: string;
};
export type TerminalPayload = {
  readonly scope: EvaluationFactScope;
  readonly runId: string;
  readonly sampleId: string;
  readonly armId: string;
  readonly attempt: number;
  readonly clusterId: string;
  readonly state: TerminalRunState;
  readonly outcome: string;
  readonly technicalFailure: boolean;
  readonly terminalAt: string;
  readonly collectedAt: string;
};
export type ScorePayload = {
  readonly scope: EvaluationFactScope;
  readonly receiptId: string;
  readonly runId: string;
  readonly sampleId: string;
  readonly armId: string;
  readonly attempt: number;
  readonly score: number;
  readonly passed: boolean;
  readonly clinicalDegradation: boolean;
  readonly clinicalCriticalError: boolean;
  readonly scoredAt: string;
};
export type SafetyPayload = {
  readonly scope: EvaluationFactScope;
  readonly newCriticalClinicalErrors: number;
  readonly oldScenarioDegradation: boolean;
  readonly covered: readonly string[];
  readonly signedAt: string;
};

export type ParsedFreeze = { readonly fact: EvaluationFact; readonly payload: FreezePayload };
export type ParsedBind = { readonly fact: EvaluationFact; readonly payload: BindPayload };
export type ParsedTerminal = { readonly fact: EvaluationFact; readonly payload: TerminalPayload };
export type ParsedScore = { readonly fact: EvaluationFact; readonly payload: ScorePayload };
export type ParsedSafety = { readonly fact: EvaluationFact; readonly payload: SafetyPayload };
export type ParsedFactSet = {
  readonly freeze: ParsedFreeze | undefined;
  readonly binds: readonly ParsedBind[];
  readonly terminals: readonly ParsedTerminal[];
  readonly scores: readonly ParsedScore[];
  readonly safety: ParsedSafety | undefined;
};

function readScopeStamp(value: unknown, expected: EvaluationFactScope, label: string): EvaluationFactScope {
  if (!isPlainRecord(value)) fail(`${label} 缺域戳`);
  assertKeys(value, ['tenantId', 'projectId', 'preregistrationId', 'evaluationSetId'], [], label);
  const stamp = value as unknown as EvaluationFactScope;
  validateScopeShape(stamp);
  if (stamp.tenantId !== expected.tenantId || stamp.projectId !== expected.projectId
      || stamp.preregistrationId !== expected.preregistrationId
      || stamp.evaluationSetId !== expected.evaluationSetId) {
    throw new PlatformError('PREREGISTRATION_MISMATCH', `${label} 跨域`);
  }
  return stamp;
}

function parseFreezePayload(raw: unknown, scope: EvaluationFactScope): FreezePayload {
  if (!isPlainRecord(raw)) fail('FREEZE 载荷非对象');
  assertKeys(raw, ['scope', 'frozenDigest', 'preregistrationDigest', 'sources', 'strata', 'samples', 'arms', 'clusters', 'frozenAt'], [], 'FREEZE');
  const factScope = readScopeStamp(raw.scope, scope, 'FREEZE');
  const frozenDigest = raw.frozenDigest;
  const preregistrationDigest = raw.preregistrationDigest;
  if (typeof frozenDigest !== 'string' || !HEX64.test(frozenDigest)) fail('FREEZE frozenDigest 非法');
  if (typeof preregistrationDigest !== 'string' || !HEX64.test(preregistrationDigest)) fail('FREEZE preregistrationDigest 非法');
  if (!isStrictInstant(raw.frozenAt)) fail('FREEZE frozenAt 非法');
  if (!isPlainRecord(raw.sources)) fail('FREEZE sources 非对象');
  assertKeys(raw.sources, ['seenIds', 'knownMasterDigests', 'knownAuthors'], [], 'FREEZE.sources');
  const sources: FactSources = {
    seenIds: readStringArray(raw.sources.seenIds, 'FREEZE.sources.seenIds'),
    knownMasterDigests: readStringArray(raw.sources.knownMasterDigests, 'FREEZE.sources.knownMasterDigests'),
    knownAuthors: readStringArray(raw.sources.knownAuthors, 'FREEZE.sources.knownAuthors'),
  };
  readUnique(sources.seenIds, 'FREEZE.sources.seenIds');
  readUnique(sources.knownMasterDigests, 'FREEZE.sources.knownMasterDigests');
  readUnique(sources.knownAuthors, 'FREEZE.sources.knownAuthors');
  if (!Array.isArray(raw.strata) || raw.strata.length === 0) fail('FREEZE strata 缺层');
  const strata: FreezeStrataLayer[] = raw.strata.map((item) => {
    if (!isPlainRecord(item)) fail('FREEZE strata 条目非法');
    assertKeys(item, ['layer', 'caseIds'], [], 'FREEZE.strata');
    if (!isTokenOf(item.layer)) fail('FREEZE.strata.layer 非法');
    const caseIds = readTokenArray(item.caseIds, 'FREEZE.strata.caseIds');
    if (caseIds.length === 0) fail('FREEZE.strata.caseIds 为空');
    readUnique(caseIds, 'FREEZE.strata.caseIds');
    return Object.freeze({ layer: item.layer, caseIds });
  });
  readUnique(strata.map((item) => item.layer), 'FREEZE.strata.layer');
  if (!Array.isArray(raw.samples) || raw.samples.length === 0) fail('FREEZE samples 为空');
  const samples: FreezeSample[] = raw.samples.map((item) => {
    if (!isPlainRecord(item)) fail('FREEZE samples 条目非法');
    assertKeys(item, ['sourceFamilyId', 'caseId', 'inputDigest', 'template', 'scenario'], [], 'FREEZE.samples');
    for (const field of ['sourceFamilyId', 'caseId', 'inputDigest', 'template', 'scenario'] as const) {
      const value = item[field];
      if (typeof value !== 'string' || value.trim() === '' || value !== value.trim()) fail(`FREEZE.samples.${field} 非法`);
    }
    return Object.freeze({
      sourceFamilyId: item.sourceFamilyId as string, caseId: item.caseId as string,
      inputDigest: item.inputDigest as string, template: item.template as string,
      scenario: item.scenario as string,
    });
  });
  readUnique(samples.map((item) => item.caseId), 'FREEZE.samples.caseId');
  readUnique(samples.map((item) => JSON.stringify([
    item.sourceFamilyId, item.caseId, item.inputDigest, item.template, item.scenario,
  ])), 'FREEZE.samples 配对键');
  if (!Array.isArray(raw.arms) || raw.arms.length === 0) fail('FREEZE arms 为空');
  const arms: FreezeArmPayload[] = raw.arms.map((item) => {
    if (!isPlainRecord(item)) fail('FREEZE arms 条目非法');
    assertKeys(item, ['armId', 'kind', 'config', 'snapshotDigest'], [], 'FREEZE.arms');
    if (!isTokenOf(item.armId) || !isTokenOf(item.kind)) fail('FREEZE.arms 身份非法');
    if (!isPlainRecord(item.config) || Object.keys(item.config).length === 0) fail('FREEZE.arms.config 非法');
    if (typeof item.snapshotDigest !== 'string' || !HEX64.test(item.snapshotDigest)) fail('FREEZE.arms.snapshotDigest 非法');
    const expected = sha256Canonical({ armId: item.armId, kind: item.kind, config: item.config });
    if (item.snapshotDigest !== expected) fail('FREEZE.arms.snapshotDigest 与原件不符');
    return Object.freeze({
      armId: item.armId, kind: item.kind,
      config: Object.freeze({ ...item.config }) as Record<string, unknown>, snapshotDigest: item.snapshotDigest,
    });
  });
  readUnique(arms.map((item) => item.armId), 'FREEZE.arms.armId');
  if (!Array.isArray(raw.clusters) || raw.clusters.length === 0) fail('FREEZE clusters 为空');
  const clusters: FreezeClusterPayload[] = raw.clusters.map((item) => {
    if (!isPlainRecord(item)) fail('FREEZE clusters 条目非法');
    assertKeys(item, ['clusterId', 'sampleIds', 'seenIds', 'masterDigests', 'authors'], ['independentMasterDigest'], 'FREEZE.clusters');
    if (!isTokenOf(item.clusterId)) fail('FREEZE.clusters.clusterId 非法');
    const sampleIds = readTokenArray(item.sampleIds, 'FREEZE.clusters.sampleIds');
    if (sampleIds.length === 0) fail('FREEZE.clusters.sampleIds 为空');
    readUnique(sampleIds, 'FREEZE.clusters.sampleIds');
    const independent = item.independentMasterDigest;
    if (independent !== undefined && (typeof independent !== 'string' || independent.trim() === '' || independent !== independent.trim())) {
      fail('FREEZE.clusters.independentMasterDigest 非法');
    }
    const base = {
      clusterId: item.clusterId, sampleIds,
      seenIds: readStringArray(item.seenIds, 'FREEZE.clusters.seenIds'),
      masterDigests: readStringArray(item.masterDigests, 'FREEZE.clusters.masterDigests'),
      authors: readStringArray(item.authors, 'FREEZE.clusters.authors'),
    };
    return Object.freeze(independent === undefined ? base : { ...base, independentMasterDigest: independent });
  });
  readUnique(clusters.map((item) => item.clusterId), 'FREEZE.clusters.clusterId');
  const sampleIds = samples.map((item) => item.caseId);
  const clusterMembers = clusters.flatMap((item) => [...item.sampleIds]);
  readUnique(clusterMembers, 'FREEZE.clusters 样本归属');
  for (const member of clusterMembers) if (!sampleIds.includes(member)) fail(`FREEZE.clusters 含未知样本: ${member}`);
  for (const sampleId of sampleIds) if (!clusterMembers.includes(sampleId)) fail(`FREEZE.clusters 漏样本: ${sampleId}`);
  const frozenContent = {
    preregistrationDigest, sources, strata, samples, arms, clusters,
  };
  if (sha256Canonical(frozenContent) !== frozenDigest) fail('FREEZE frozenDigest 不可复算');
  return Object.freeze({
    scope: factScope, frozenDigest, preregistrationDigest, sources,
    strata: Object.freeze(strata), samples: Object.freeze(samples),
    arms: Object.freeze(arms), clusters: Object.freeze(clusters), frozenAt: raw.frozenAt,
  });
}

function parseBindPayload(raw: unknown, scope: EvaluationFactScope): BindPayload {
  if (!isPlainRecord(raw)) fail('BIND 载荷非对象');
  const required = ['scope', 'preregistrationDigest', 'runId', 'sampleId', 'armId', 'attempt', 'clusterId',
    'sourceFamilyId', 'inputDigest', 'template', 'scenario', 'armSnapshotDigest', 'runConfigDigest', 'boundAt'] as const;
  assertKeys(raw, required, [], 'BIND');
  const factScope = readScopeStamp(raw.scope, scope, 'BIND');
  if (!isTokenOf(raw.runId) || !isTokenOf(raw.sampleId) || !isTokenOf(raw.armId)
      || !isTokenOf(raw.clusterId) || typeof raw.attempt !== 'number' || !Number.isSafeInteger(raw.attempt) || raw.attempt < 1) {
    fail('BIND 身份字段非法');
  }
  for (const field of ['sourceFamilyId', 'inputDigest', 'template', 'scenario'] as const) {
    if (typeof raw[field] !== 'string' || (raw[field] as string).trim() === '') fail(`BIND ${field} 非法`);
  }
  if (typeof raw.armSnapshotDigest !== 'string' || !HEX64.test(raw.armSnapshotDigest)) fail('BIND armSnapshotDigest 非法');
  if (typeof raw.preregistrationDigest !== 'string' || !HEX64.test(raw.preregistrationDigest)) {
    fail('BIND preregistrationDigest 非法');
  }
  if (typeof raw.runConfigDigest !== 'string' || !HEX64.test(raw.runConfigDigest)) fail('BIND runConfigDigest 非法');
  if (!isStrictInstant(raw.boundAt)) fail('BIND boundAt 非法');
  return Object.freeze({
    scope: factScope, preregistrationDigest: raw.preregistrationDigest, runId: raw.runId,
    sampleId: raw.sampleId, armId: raw.armId, attempt: raw.attempt,
    clusterId: raw.clusterId, sourceFamilyId: raw.sourceFamilyId as string, inputDigest: raw.inputDigest as string,
    template: raw.template as string, scenario: raw.scenario as string,
    armSnapshotDigest: raw.armSnapshotDigest, runConfigDigest: raw.runConfigDigest, boundAt: raw.boundAt,
  });
}

function parseTerminalPayload(raw: unknown, scope: EvaluationFactScope): TerminalPayload {
  if (!isPlainRecord(raw)) fail('TERMINAL 载荷非对象');
  assertKeys(raw, ['scope', 'runId', 'sampleId', 'armId', 'attempt', 'clusterId', 'state', 'outcome', 'technicalFailure', 'terminalAt', 'collectedAt'], [], 'TERMINAL');
  const factScope = readScopeStamp(raw.scope, scope, 'TERMINAL');
  if (!isTokenOf(raw.runId) || !isTokenOf(raw.sampleId) || !isTokenOf(raw.armId) || !isTokenOf(raw.clusterId)
      || typeof raw.attempt !== 'number' || !Number.isSafeInteger(raw.attempt) || raw.attempt < 1) {
    fail('TERMINAL 身份字段非法');
  }
  if (!TERMINAL_STATES.includes(raw.state as TerminalRunState)) fail('TERMINAL state 非终态');
  const state = raw.state as TerminalRunState;
  if (raw.outcome !== outcomeOfTerminal(state)) fail('TERMINAL outcome 与 state 映射不符');
  if (raw.technicalFailure !== (state !== 'SUCCEEDED')) fail('TERMINAL technicalFailure 与 state 不符');
  if (!isStrictInstant(raw.terminalAt) || !isStrictInstant(raw.collectedAt)) fail('TERMINAL 时刻非法');
  if (Date.parse(raw.collectedAt) < Date.parse(raw.terminalAt)) fail('TERMINAL 采集早于终态');
  return Object.freeze({
    scope: factScope, runId: raw.runId, sampleId: raw.sampleId, armId: raw.armId, attempt: raw.attempt,
    clusterId: raw.clusterId, state, outcome: raw.outcome as string,
    technicalFailure: raw.technicalFailure as boolean, terminalAt: raw.terminalAt, collectedAt: raw.collectedAt,
  });
}

function parseScorePayload(raw: unknown, scope: EvaluationFactScope): ScorePayload {
  if (!isPlainRecord(raw)) fail('SCORE 载荷非对象');
  assertKeys(raw, ['scope', 'receiptId', 'runId', 'sampleId', 'armId', 'attempt', 'score', 'passed', 'clinicalDegradation', 'clinicalCriticalError', 'scoredAt'], [], 'SCORE');
  const factScope = readScopeStamp(raw.scope, scope, 'SCORE');
  if (!isTokenOf(raw.receiptId) || !isTokenOf(raw.runId) || !isTokenOf(raw.sampleId) || !isTokenOf(raw.armId)
      || typeof raw.attempt !== 'number' || !Number.isSafeInteger(raw.attempt) || raw.attempt < 1) {
    fail('SCORE 身份字段非法');
  }
  if (typeof raw.score !== 'number' || !Number.isFinite(raw.score)) fail('SCORE score 非法');
  if (typeof raw.passed !== 'boolean' || typeof raw.clinicalDegradation !== 'boolean'
      || typeof raw.clinicalCriticalError !== 'boolean') {
    fail('SCORE 标志非法');
  }
  if (!isStrictInstant(raw.scoredAt)) fail('SCORE scoredAt 非法');
  return Object.freeze({
    scope: factScope, receiptId: raw.receiptId, runId: raw.runId, sampleId: raw.sampleId, armId: raw.armId,
    attempt: raw.attempt, score: raw.score, passed: raw.passed,
    clinicalDegradation: raw.clinicalDegradation, clinicalCriticalError: raw.clinicalCriticalError,
    scoredAt: raw.scoredAt,
  });
}

function parseSafetyPayload(raw: unknown, scope: EvaluationFactScope): SafetyPayload {
  if (!isPlainRecord(raw)) fail('SAFETY 载荷非对象');
  assertKeys(raw, ['scope', 'newCriticalClinicalErrors', 'oldScenarioDegradation', 'covered', 'signedAt'], [], 'SAFETY');
  const factScope = readScopeStamp(raw.scope, scope, 'SAFETY');
  if (typeof raw.newCriticalClinicalErrors !== 'number' || !Number.isSafeInteger(raw.newCriticalClinicalErrors)
      || raw.newCriticalClinicalErrors < 0) {
    fail('SAFETY newCriticalClinicalErrors 非法');
  }
  if (typeof raw.oldScenarioDegradation !== 'boolean') fail('SAFETY oldScenarioDegradation 非法');
  const covered = readStringArray(raw.covered, 'SAFETY.covered');
  readUnique(covered, 'SAFETY.covered');
  if (!isStrictInstant(raw.signedAt)) fail('SAFETY signedAt 非法');
  return Object.freeze({
    scope: factScope, newCriticalClinicalErrors: raw.newCriticalClinicalErrors,
    oldScenarioDegradation: raw.oldScenarioDegradation, covered: Object.freeze([...covered]), signedAt: raw.signedAt,
  });
}

function assertBaseFact(raw: unknown, scope: EvaluationFactScope): { fact: EvaluationFact; payload: Record<string, unknown> } {
  if (!isPlainRecord(raw)) fail('事实行不是对象');
  assertKeys(raw, ['kind', 'key', 'runId', 'actorId', 'createdAt', 'payload'], [], '事实行');
  if (!['FREEZE', 'BIND', 'TERMINAL', 'SCORE', 'SAFETY'].includes(raw.kind as string)) fail('事实 kind 非法');
  if (typeof raw.key !== 'string' || raw.key === '' || raw.key.length > 4096) fail('事实 key 非法');
  if (raw.runId !== null && !isTokenOf(raw.runId)) fail('事实 runId 非法');
  if (!isTokenOf(raw.actorId)) fail('事实 actorId 非法');
  if (!isStrictInstant(raw.createdAt)) fail('事实 createdAt 非法');
  if (!isPlainRecord(raw.payload)) fail('事实 payload 非对象');
  validateScopeShape(scope);
  return { fact: raw as unknown as EvaluationFact, payload: raw.payload };
}

/** 读取并严格校验整个域的事实集合：任何坏行、重复、跨域、错臂、断档都直接拒绝。 */
export function readScopeFacts(facts: EvaluationFactStore, scope: EvaluationFactScope): ParsedFactSet {
  validateScopeShape(scope);
  const rows = facts.list(scope);
  if (!Array.isArray(rows)) fail('事实账本 list 返回非数组');
  let freeze: ParsedFreeze | undefined;
  const binds: ParsedBind[] = [];
  const terminals: ParsedTerminal[] = [];
  const scores: ParsedScore[] = [];
  let safety: ParsedSafety | undefined;
  const bindKeys = new Set<string>();
  const bindRunIds = new Set<string>();
  const terminalKeys = new Set<string>();
  const scoreKeys = new Set<string>();
  for (const row of rows) {
    const { fact, payload } = assertBaseFact(row, scope);
    if (fact.kind === 'FREEZE') {
      if (freeze !== undefined) fail('FREEZE 重复');
      if (fact.key !== '@' || fact.runId !== null) fail('FREEZE key/runId 非法');
      freeze = { fact, payload: parseFreezePayload(payload, scope) };
    } else if (fact.kind === 'SAFETY') {
      if (safety !== undefined) fail('SAFETY 重复');
      if (fact.key !== '@' || fact.runId !== null) fail('SAFETY key/runId 非法');
      safety = { fact, payload: parseSafetyPayload(payload, scope) };
    } else if (fact.kind === 'BIND') {
      const parsed = parseBindPayload(payload, scope);
      if (fact.runId !== parsed.runId) fail('BIND runId 与载荷不符');
      if (fact.key !== bindKeyOf(parsed.sampleId, parsed.armId, parsed.attempt)) fail('BIND key 与载荷不符');
      if (bindKeys.has(fact.key)) fail('BIND key 重复');
      bindKeys.add(fact.key);
      if (bindRunIds.has(parsed.runId)) fail(`BIND runId 重复使用: ${parsed.runId}`);
      bindRunIds.add(parsed.runId);
      binds.push({ fact, payload: parsed });
    } else if (fact.kind === 'TERMINAL') {
      const parsed = parseTerminalPayload(payload, scope);
      if (fact.key !== parsed.runId || fact.runId !== parsed.runId) fail('TERMINAL key/runId 不符');
      if (terminalKeys.has(fact.key)) fail('TERMINAL 重复');
      terminalKeys.add(fact.key);
      terminals.push({ fact, payload: parsed });
    } else {
      const parsed = parseScorePayload(payload, scope);
      if (fact.key !== parsed.runId || fact.runId !== parsed.runId) fail('SCORE key/runId 不符');
      if (scoreKeys.has(fact.key)) fail('SCORE 重复');
      scoreKeys.add(fact.key);
      scores.push({ fact, payload: parsed });
    }
  }
  if (binds.length > 0 && freeze === undefined) fail('有绑定事实但缺 FREEZE');
  if (terminals.length > 0 && binds.length === 0) fail('有终态事实但缺 BIND');
  if (scores.length > 0 && binds.length === 0) fail('有评分事实但缺 BIND');
  const freezePayload = freeze?.payload;
  const sampleByCase = new Map<string, FreezeSample>();
  const clusterOfCase = new Map<string, string>();
  const armById = new Map<string, FreezeArmPayload>();
  if (freezePayload !== undefined) {
    for (const sample of freezePayload.samples) sampleByCase.set(sample.caseId, sample);
    for (const cluster of freezePayload.clusters) for (const sampleId of cluster.sampleIds) clusterOfCase.set(sampleId, cluster.clusterId);
    for (const arm of freezePayload.arms) armById.set(arm.armId, arm);
  }
  const bindByKey = new Map<string, ParsedBind>();
  const bindByRun = new Map<string, ParsedBind>();
  const pairAttempts = new Map<string, number[]>();
  for (const bind of binds) {
    const { payload } = bind;
    if (freezePayload !== undefined) {
      const sample = sampleByCase.get(payload.sampleId);
      if (sample === undefined) fail(`BIND 样本不在冻结集: ${payload.sampleId}`);
      if (sample.sourceFamilyId !== payload.sourceFamilyId || sample.inputDigest !== payload.inputDigest
          || sample.template !== payload.template || sample.scenario !== payload.scenario) {
        fail(`BIND 样本配对字段与冻结不符: ${payload.sampleId}`);
      }
      if (clusterOfCase.get(payload.sampleId) !== payload.clusterId) fail(`BIND 错簇: ${payload.sampleId}`);
      if (payload.preregistrationDigest !== freezePayload.preregistrationDigest) {
        fail(`BIND 预登记摘要与冻结不符: ${payload.sampleId}`);
      }
      const arm = armById.get(payload.armId);
      if (arm === undefined) fail(`BIND 臂不在冻结集: ${payload.armId}`);
      if (arm.snapshotDigest !== payload.armSnapshotDigest) fail(`BIND 臂原件摘要与冻结不符: ${payload.armId}`);
      if (payload.runConfigDigest !== sha256Canonical(arm.config)) {
        fail(`BIND 配置摘要与冻结原件不符: ${payload.armId}`);
      }
      if (Date.parse(payload.boundAt) < Date.parse(freezePayload.frozenAt)) fail('BIND 早于冻结');
    }
    bindByKey.set(bindKeyOf(payload.sampleId, payload.armId, payload.attempt), bind);
    bindByRun.set(payload.runId, bind);
    const pairLabel = JSON.stringify([payload.sampleId, payload.armId]);
    const list = pairAttempts.get(pairLabel) ?? [];
    list.push(payload.attempt);
    pairAttempts.set(pairLabel, list);
  }
  for (const [pairLabel, attempts] of pairAttempts) {
    const sorted = [...attempts].sort((left, right) => left - right);
    if (sorted.some((value, index) => value !== index + 1)) fail(`绑定序号不连续: ${pairLabel}`);
  }
  const terminalByRun = new Map<string, ParsedTerminal>();
  for (const terminal of terminals) {
    const bind = bindByRun.get(terminal.payload.runId);
    if (bind === undefined) fail(`TERMINAL 无对应 BIND: ${terminal.payload.runId}`);
    const { payload } = terminal;
    if (payload.sampleId !== bind.payload.sampleId || payload.armId !== bind.payload.armId
        || payload.attempt !== bind.payload.attempt || payload.clusterId !== bind.payload.clusterId) {
      fail(`TERMINAL 身份与 BIND 不符: ${payload.runId}`);
    }
    if (Date.parse(payload.terminalAt) < Date.parse(bind.fact.createdAt)) fail(`TERMINAL 早于绑定: ${payload.runId}`);
    terminalByRun.set(payload.runId, terminal);
  }
  const scoreByRun = new Map<string, ParsedScore>();
  for (const score of scores) {
    const bind = bindByRun.get(score.payload.runId);
    if (bind === undefined) fail(`SCORE 无对应 BIND: ${score.payload.runId}`);
    const terminal = terminalByRun.get(score.payload.runId);
    if (terminal === undefined) fail(`SCORE 无真实终态: ${score.payload.runId}`);
    const { payload } = score;
    if (payload.sampleId !== bind.payload.sampleId || payload.armId !== bind.payload.armId
        || payload.attempt !== bind.payload.attempt) {
      fail(`SCORE 身份与 BIND 不符: ${payload.runId}`);
    }
    if (terminal.payload.state !== 'SUCCEEDED' && payload.passed) fail(`失败不得记通过: ${payload.runId}`);
    if (Date.parse(payload.scoredAt) < Date.parse(terminal.payload.collectedAt)) fail(`SCORE 早于终态采集: ${payload.runId}`);
    // CR-03 读写同口径：评分者须独立于冻结/执行方，坏行伪造同人一律拒。
    if (freeze !== undefined && score.fact.actorId === freeze.fact.actorId) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', `评分者不得是冻结方: ${payload.runId}`);
    }
    if (binds.some((item) => item.fact.actorId === score.fact.actorId)
        || terminals.some((item) => item.fact.actorId === score.fact.actorId)) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', `评分者不得是执行方: ${payload.runId}`);
    }
    scoreByRun.set(payload.runId, score);
  }
  if (safety !== undefined) {
    if (binds.length === 0) fail('SAFETY 无绑定覆盖');
    // CR-03 读写同口径：安全者须独立于评分者与冻结/执行方，伪造同人读时同样拒。
    if (scores.some((item) => item.fact.actorId === safety.fact.actorId)) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', '安全者不得是评分方');
    }
    if (freeze !== undefined && freeze.fact.actorId === safety.fact.actorId) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', '安全者不得是冻结方');
    }
    if (binds.some((item) => item.fact.actorId === safety.fact.actorId)
        || terminals.some((item) => item.fact.actorId === safety.fact.actorId)) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', '安全者不得是执行方');
    }
    const sortedKeys = [...bindKeys].sort();
    if (!sameStrings([...safety.payload.covered].sort(), sortedKeys)) fail('SAFETY 未覆盖全部绑定');
    let criticalErrors = 0;
    let degraded = false;
    for (const bind of binds) {
      const terminal = terminalByRun.get(bind.payload.runId);
      if (terminal === undefined) fail(`SAFETY 覆盖绑定缺终态: ${bind.payload.runId}`);
      const score = scoreByRun.get(bind.payload.runId);
      if (score === undefined) fail(`SAFETY 覆盖绑定缺评分: ${bind.payload.runId}`);
      if (score.payload.clinicalCriticalError) criticalErrors += 1;
      if (score.payload.clinicalDegradation) degraded = true;
      if (Date.parse(safety.payload.signedAt) < Date.parse(bind.fact.createdAt)) fail('SAFETY 早于绑定');
      if (Date.parse(safety.payload.signedAt) < Date.parse(terminal.payload.collectedAt)) fail('SAFETY 早于终态');
      if (Date.parse(safety.payload.signedAt) < Date.parse(score.payload.scoredAt)) fail('SAFETY 早于评分');
    }
    if (criticalErrors > 0 && safety.payload.newCriticalClinicalErrors < criticalErrors) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', 'SAFETY 抹掉已知严重临床错误');
    }
    if (degraded && !safety.payload.oldScenarioDegradation) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', 'SAFETY 抹掉已知临床退化');
    }
  }
  binds.sort((left, right) => {
    const keys: readonly (readonly [string, string, number])[] = [
      [left.payload.sampleId, left.payload.armId, left.payload.attempt],
      [right.payload.sampleId, right.payload.armId, right.payload.attempt],
    ];
    const [a, b] = keys;
    return a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : a[1]! < b[1]! ? -1 : a[1]! > b[1]! ? 1 : a[2]! - b[2]!;
  });
  return Object.freeze({
    freeze, binds: Object.freeze(binds), terminals: Object.freeze(terminals),
    scores: Object.freeze(scores), safety,
  });
}

function scopeFromQuery(query: {
  readonly tenantId?: unknown; readonly projectId?: unknown;
  readonly preregistrationId?: unknown; readonly evaluationSetId?: unknown;
}): EvaluationFactScope {
  if (!isPlainRecord(query)) fail('查询条件非对象');
  const scope = {
    tenantId: query.tenantId, projectId: query.projectId,
    preregistrationId: query.preregistrationId, evaluationSetId: query.evaluationSetId,
  };
  if (typeof scope.evaluationSetId !== 'string' || !isTokenOf(scope.evaluationSetId)) {
    fail('五口查询缺少同域 evaluationSetId');
  }
  validateScopeShape(scope);
  return Object.freeze({
    tenantId: scope.tenantId as string, projectId: scope.projectId as string,
    preregistrationId: scope.preregistrationId as string, evaluationSetId: scope.evaluationSetId,
  });
}

/** 本次命令评分回执（独立命令回执读口）：与统计口径 actualScoringReceipts（仅首试）相互独立、
 *  不得互相代替；同域精确绑定 receiptId+sampleId+armId+runId+attempt（含重试副表事实）。 */
export interface ActualCommandScoringReceiptFact {
  readonly receiptId: string;
  readonly sampleId: string;
  readonly armId: string;
  readonly runId: string;
  readonly attempt: number;
  readonly score: number;
}

export interface ActualCommandScoringReceiptQuery extends ActualAttemptsQuery {
  readonly receiptId: string;
  readonly runId: string;
}

/** 本次命令评分回执读口：缺证返回 undefined；标识冲突或 Run 串用显式抛错（由调用方同事务回滚）。 */
export type ActualCommandScoringReceiptPort = (
  query: ActualCommandScoringReceiptQuery,
) => ActualCommandScoringReceiptFact | undefined;

export interface EvaluationFactPorts {
  readonly actualAttempts: ActualAttemptsPort;
  readonly actualSafetyGate: ActualSafetyGatePort;
  readonly actualContaminationClusters: ActualContaminationClustersPort;
  readonly actualScoringReceipts: ActualScoringReceiptsPort;
  readonly actualArmSnapshots: ActualArmSnapshotsPort;
  readonly actualCommandScoringReceipt?: ActualCommandScoringReceiptPort;
}

/** 装配五口只读投影：全部读自同一事实账本，不接受任何请求自报或 evaluate 结果。 */
export function createEvaluationFactPorts(facts: EvaluationFactStore): EvaluationFactPorts {
  const actualAttempts: ActualAttemptsPort = (query) => {
    const parsed = readScopeFacts(facts, scopeFromQuery(query));
    if (parsed.freeze === undefined || parsed.binds.length === 0) return undefined;
    const terminalByRun = new Map(parsed.terminals.map((item) => [item.payload.runId, item] as const));
    const scoreByRun = new Map(parsed.scores.map((item) => [item.payload.runId, item] as const));
    const out: ActualAttemptFact[] = [];
    for (const bind of parsed.binds) {
      const terminal = terminalByRun.get(bind.payload.runId);
      if (terminal === undefined) fail(`绑定试次缺 TERMINAL: ${bind.payload.runId}`);
      const score = scoreByRun.get(bind.payload.runId);
      const base = {
        sourceFamilyId: bind.payload.sourceFamilyId,
        caseId: bind.payload.sampleId,
        inputDigest: bind.payload.inputDigest,
        template: bind.payload.template,
        scenario: bind.payload.scenario,
        armId: bind.payload.armId,
        clusterId: bind.payload.clusterId,
        attempt: bind.payload.attempt,
        outcome: terminal.payload.outcome,
        technicalFailure: terminal.payload.technicalFailure,
        runId: bind.payload.runId,
      };
      if (score === undefined) {
        out.push(Object.freeze(base));
      } else {
        out.push(Object.freeze({
          ...base, passed: score.payload.passed,
          clinicalDegradation: score.payload.clinicalDegradation,
          clinicalCriticalError: score.payload.clinicalCriticalError,
        }));
      }
    }
    return Object.freeze(out);
  };
  const actualSafetyGate: ActualSafetyGatePort = (query) => {
    const parsed = readScopeFacts(facts, scopeFromQuery(query));
    if (parsed.safety === undefined) return undefined;
    const gate: ClinicalSafetyGate = Object.freeze({
      newCriticalClinicalErrors: parsed.safety.payload.newCriticalClinicalErrors,
      oldScenarioDegradation: parsed.safety.payload.oldScenarioDegradation,
    });
    return gate;
  };
  const actualContaminationClusters: ActualContaminationClustersPort = (query) => {
    const parsed = readScopeFacts(facts, scopeFromQuery(query));
    if (parsed.freeze === undefined) return undefined;
    const factsOut: ActualContaminationClusterFact[] = parsed.freeze.payload.clusters.map((cluster) => Object.freeze(
      cluster.independentMasterDigest === undefined
        ? { clusterId: cluster.clusterId, seenIds: cluster.seenIds, masterDigests: cluster.masterDigests, authors: cluster.authors }
        : {
          clusterId: cluster.clusterId, seenIds: cluster.seenIds, masterDigests: cluster.masterDigests,
          authors: cluster.authors, independentMasterDigest: cluster.independentMasterDigest,
        },
    ));
    return Object.freeze(factsOut);
  };
  const actualScoringReceipts: ActualScoringReceiptsPort = (query) => {
    const parsed = readScopeFacts(facts, scopeFromQuery(query));
    if (parsed.scores.length === 0) return undefined;
    const receipts: ActualScoringReceiptFact[] = [];
    for (const score of parsed.scores) {
      if (score.payload.attempt !== 1) continue;
      receipts.push(Object.freeze({
        receiptId: score.payload.receiptId, sampleId: score.payload.sampleId,
        armId: score.payload.armId, runId: score.payload.runId, score: score.payload.score,
      }));
    }
    if (receipts.length === 0) return undefined;
    return Object.freeze(receipts);
  };
  const actualCommandScoringReceipt: ActualCommandScoringReceiptPort = (query) => {
    if (!isPlainRecord(query) || !isTokenOf(query.receiptId) || !isTokenOf(query.runId)) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '本次命令评分回执查询条件非法');
    }
    const parsed = readScopeFacts(facts, scopeFromQuery(query));
    const matched = parsed.scores.filter((score) => score.payload.receiptId === query.receiptId);
    if (matched.length === 0) return undefined;
    if (matched.length !== 1) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '本次命令评分回执标识冲突');
    }
    const score = matched[0]!;
    if (score.payload.runId !== query.runId) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', '本次命令评分回执 Run 串用冲突');
    }
    return Object.freeze({
      receiptId: score.payload.receiptId,
      sampleId: score.payload.sampleId,
      armId: score.payload.armId,
      runId: score.payload.runId,
      attempt: score.payload.attempt,
      score: score.payload.score,
    });
  };
  const actualArmSnapshots: ActualArmSnapshotsPort = (query) => {
    const parsed = readScopeFacts(facts, scopeFromQuery(query));
    if (parsed.freeze === undefined) return undefined;
    const snaps: ActualArmSnapshotFact[] = parsed.freeze.payload.arms.map((arm) => Object.freeze({
      armId: arm.armId, kind: arm.kind, snapshotDigest: arm.snapshotDigest,
    }));
    return Object.freeze(snaps);
  };
  return Object.freeze({
    actualAttempts, actualSafetyGate, actualContaminationClusters, actualScoringReceipts, actualArmSnapshots,
    actualCommandScoringReceipt,
  });
}
