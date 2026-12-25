/** W5B 真实执行领域服务：冻结/绑定/终态采集/独立评分/安全签发五命令，全部在事务锁内
 *  追加到独立事实账本；对外只暴露五口只读投影（role-evaluation-fact-ports.ts）。
 *  终态只来自服务端真实 run 取证，不采信请求自报；失败保留分母；重试仅在首试终结后；
 *  评分只投首试回执且失败不得记通过；安全须覆盖全部绑定、不得抹掉已知临床退化/严重错误，
 *  签发后批次锁定。生产 DB 与路由由他人装配，本模块只用注入接口（另人实现）。 */
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';
import { canonicalJson } from './preregistration.js';
import {
  bindKeyOf,
  createEvaluationFactPorts,
  isPlainRecord,
  isStrictInstant,
  isTokenOf,
  outcomeOfTerminal,
  readScopeFacts,
  sha256Canonical,
  validateScopeShape,
  type EvaluationFact,
  type EvaluationFactKind,
  type EvaluationFactPorts,
  type EvaluationFactScope,
  type EvaluationFactStore,
  type RunLifecycleState,
  type TerminalRunState,
} from './role-evaluation-fact-ports.js';
import {
  buildFreezePayload,
  validateLockedRegistration,
  type LockedPreregistrationRecord,
} from './role-evaluation-freeze.js';

export interface ExecutionRunFact {
  readonly runId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly state: RunLifecycleState;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly terminalAt: string | null;
  readonly launchId?: string;
  /** 真实 run 的输入摘要（runs.input_digest 与 runGet 双核），不得来自 input.evaluation 自嵌。 */
  readonly inputDigest: string;
  /** 从真实 run 生产字段复原的受控四维配置（model/role/release/knowledge）。 */
  readonly armConfig: Record<string, unknown>;
  /** 受控四维配置摘要（服务端规范化 sha256），必须与冻结原件复算一致。 */
  readonly configDigest: string;
  /** run 历史 dispatch 事件计数：重试回 QUEUED 后 launchId 清空但历史已有 launch。 */
  readonly launchCount: number;
}

export interface EvaluationExecutionDeps {
  readonly facts: EvaluationFactStore;
  now(): string;
  /** 事务锁：实现方须在锁内执行 work（同域串行、失败回滚），不得吞错。 */
  transaction<T>(scope: EvaluationFactScope, work: () => T): T;
  /** 可锁的同域密封登记（服务端权威留档，须在事务内取）。 */
  readonly preregistrations: {
    getAndLock(scope: EvaluationFactScope): LockedPreregistrationRecord | undefined;
  };
  /** 可锁的真实 run 取证接口（平台运行台账权威事实，不在本模块实现）。 */
  readonly runs: {
    getAndLock(scope: EvaluationFactScope, runId: string): ExecutionRunFact | undefined;
  };
}

export interface EvaluationExecutionResult {
  readonly kind: EvaluationFactKind;
  readonly key: string;
  readonly runId: string | null;
  readonly receiptId?: string;
}

export interface EvaluationExecution {
  execute(scope: EvaluationFactScope, actorId: string, command: unknown): EvaluationExecutionResult;
  readonly ports: EvaluationFactPorts;
}

type ParsedCommand =
  | { readonly kind: 'freeze'; readonly declaration: Record<string, unknown> }
  | { readonly kind: 'bind'; readonly sampleId: string; readonly armId: string; readonly attempt: number; readonly runId: string }
  | { readonly kind: 'collect'; readonly runId: string }
  | { readonly kind: 'score'; readonly runId: string; readonly score: number; readonly passed: boolean; readonly clinicalDegradation: boolean; readonly clinicalCriticalError: boolean }
  | { readonly kind: 'safety'; readonly newCriticalClinicalErrors: number; readonly oldScenarioDegradation: boolean };

const TERMINAL_STATES: readonly TerminalRunState[] = ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'];
const HEX64 = /^[0-9a-f]{64}$/;

function invalid(message: string): never {
  throw new PlatformError('ROLE_EVALUATION_INPUT_INVALID', message);
}
function insufficient(message: string): never {
  throw new PlatformError('INSUFFICIENT_EVIDENCE', message);
}
function mismatch(message: string): never {
  throw new PlatformError('PREREGISTRATION_MISMATCH', message);
}
function sealed(message: string): never {
  throw new PlatformError('PREREGISTRATION_SEALED', message);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  for (const key of keys) if (!(key in value)) invalid(`${label} 缺字段: ${key}`);
  for (const key of Object.keys(value)) if (!keys.includes(key)) invalid(`${label} 含未知字段: ${key}`);
}

function parseCommand(command: unknown): ParsedCommand {
  if (!isPlainRecord(command)) invalid('命令非对象');
  const kind = command.kind;
  if (kind === 'freeze') {
    for (const key of ['kind', 'sources', 'strata', 'samples', 'arms', 'clusters']) {
      if (!(key in command)) invalid(`冻结命令 缺字段: ${key}`);
    }
    for (const key of Object.keys(command)) {
      if (!['kind', 'sources', 'strata', 'samples', 'arms', 'clusters', 'declaredDigest'].includes(key)) {
        invalid(`冻结命令 含未知字段: ${key}`);
      }
    }
    const declaration: Record<string, unknown> = {};
    for (const key of Object.keys(command)) if (key !== 'kind') declaration[key] = command[key];
    return { kind: 'freeze', declaration };
  }
  if (kind === 'bind') {
    exactKeys(command, ['kind', 'sampleId', 'armId', 'attempt', 'runId'], '绑定命令');
    if (!isTokenOf(command.sampleId) || !isTokenOf(command.armId) || !isTokenOf(command.runId)) invalid('绑定命令身份字段非法');
    if (typeof command.attempt !== 'number' || !Number.isSafeInteger(command.attempt) || command.attempt < 1) invalid('绑定命令 attempt 非法');
    return { kind: 'bind', sampleId: command.sampleId, armId: command.armId, attempt: command.attempt, runId: command.runId };
  }
  if (kind === 'collect') {
    exactKeys(command, ['kind', 'runId'], '采集命令');
    if (!isTokenOf(command.runId)) invalid('采集命令 runId 非法');
    return { kind: 'collect', runId: command.runId };
  }
  if (kind === 'score') {
    exactKeys(command, ['kind', 'runId', 'score', 'passed', 'clinicalDegradation', 'clinicalCriticalError'], '评分命令');
    if (!isTokenOf(command.runId)) invalid('评分命令 runId 非法');
    if (typeof command.score !== 'number' || !Number.isFinite(command.score)) invalid('评分命令 score 非法');
    if (typeof command.passed !== 'boolean' || typeof command.clinicalDegradation !== 'boolean'
        || typeof command.clinicalCriticalError !== 'boolean') {
      invalid('评分命令标志非法');
    }
    return {
      kind: 'score', runId: command.runId, score: command.score, passed: command.passed,
      clinicalDegradation: command.clinicalDegradation, clinicalCriticalError: command.clinicalCriticalError,
    };
  }
  if (kind === 'safety') {
    exactKeys(command, ['kind', 'newCriticalClinicalErrors', 'oldScenarioDegradation'], '安全命令');
    if (typeof command.newCriticalClinicalErrors !== 'number' || !Number.isSafeInteger(command.newCriticalClinicalErrors)
        || command.newCriticalClinicalErrors < 0) {
      invalid('安全命令 newCriticalClinicalErrors 非法');
    }
    if (typeof command.oldScenarioDegradation !== 'boolean') invalid('安全命令 oldScenarioDegradation 非法');
    return {
      kind: 'safety', newCriticalClinicalErrors: command.newCriticalClinicalErrors,
      oldScenarioDegradation: command.oldScenarioDegradation,
    };
  }
  return invalid('未知命令 kind');
}

function asPayload(value: object): Record<string, unknown> {
  return { ...value } as Record<string, unknown>;
}

function nowOf(deps: EvaluationExecutionDeps): string {
  const now = deps.now();
  if (!isStrictInstant(now)) invalid('服务端时钟非法');
  return now;
}

function requireRunFact(raw: ExecutionRunFact | undefined, scope: EvaluationFactScope, runId: string): ExecutionRunFact {
  if (!isPlainRecord(raw)) insufficient(`真实 run 不存在或不可锁: ${runId}`);
  const run = raw as unknown as ExecutionRunFact;
  if (run.runId !== runId) mismatch('真实 run 身份不符');
  for (const field of ['tenantId', 'projectId'] as const) {
    if (run[field] !== scope[field]) throw new PlatformError('PREREGISTRATION_MISMATCH', '真实 run 跨域');
  }
  if (typeof run.inputDigest !== 'string' || run.inputDigest.trim() === ''
      || run.inputDigest !== run.inputDigest.trim()) {
    insufficient('真实 run 缺少真实输入摘要（inputDigest）');
  }
  if (!isPlainRecord(run.armConfig) || Object.keys(run.armConfig).length === 0) {
    insufficient('真实 run 缺少受控四维配置');
  }
  if (typeof run.configDigest !== 'string' || !HEX64.test(run.configDigest)) {
    insufficient('真实 run 配置摘要非法');
  }
  if (typeof run.launchCount !== 'number' || !Number.isSafeInteger(run.launchCount) || run.launchCount < 0) {
    insufficient('真实 run 启动次数非法');
  }
  if (!isStrictInstant(run.createdAt) || !isStrictInstant(run.updatedAt)) insufficient('真实 run 时刻非法');
  if (run.terminalAt !== null && !isStrictInstant(run.terminalAt)) insufficient('真实 run 终态时刻非法');
  if (run.launchId !== undefined && !isTokenOf(run.launchId)) insufficient('真实 run launchId 非法');
  return run;
}

function assertRunMatchesBinding(
  run: ExecutionRunFact,
  expected: {
    readonly inputDigest: string;
    readonly armConfig: Record<string, unknown>;
    readonly runConfigDigest: string;
  },
): void {
  if (run.inputDigest !== expected.inputDigest) mismatch('真实 run 输入摘要与密封样本不一致');
  if (canonicalJson(run.armConfig) !== canonicalJson(expected.armConfig)) {
    mismatch('真实 run 受控配置与冻结原件不一致');
  }
  if (run.configDigest !== sha256Canonical(expected.armConfig)) {
    mismatch('真实 run 配置摘要与冻结原件不一致');
  }
  if (run.configDigest !== expected.runConfigDigest) {
    mismatch('真实 run 配置摘要与 BIND 不符');
  }
}

export function createEvaluationExecution(deps: EvaluationExecutionDeps): EvaluationExecution {
  if (!isPlainRecord(deps) || !isPlainRecord(deps.facts) || typeof deps.now !== 'function'
      || typeof deps.transaction !== 'function' || !isPlainRecord(deps.preregistrations)
      || typeof deps.preregistrations.getAndLock !== 'function' || !isPlainRecord(deps.runs)
      || typeof deps.runs.getAndLock !== 'function') {
    invalid('执行依赖不完整');
  }
  const ports = createEvaluationFactPorts(deps.facts);

  const lockRegistration = (scope: EvaluationFactScope): LockedPreregistrationRecord => {
    const record = deps.preregistrations.getAndLock(scope);
    if (record === undefined) insufficient('同域密封登记不存在');
    return validateLockedRegistration(record, scope);
  };

  const append = (scope: EvaluationFactScope, fact: EvaluationFact): void => {
    deps.facts.append(scope, fact);
  };

  function run(scope: EvaluationFactScope, actorId: string, command: unknown): EvaluationExecutionResult {
    validateScopeShape(scope);
    if (!isTokenOf(actorId)) invalid('执行者身份非法');
    const parsed = parseCommand(command);
    return deps.transaction(scope, () => {
      const registration = lockRegistration(scope);
      const state = readScopeFacts(deps.facts, scope);
      if (state.safety !== undefined) sealed('安全结论已签发，批次锁定');
      const freeze = state.freeze;
      const now = nowOf(deps);

      if (parsed.kind === 'freeze') {
        if (freeze !== undefined || state.binds.length > 0 || state.terminals.length > 0
            || state.scores.length > 0 || state.safety !== undefined) {
          sealed('批次已存在事实，不得重复冻结');
        }
        const payload = buildFreezePayload({
          registration, declaration: parsed.declaration, scope, actorId, now,
        });
        append(scope, {
          kind: 'FREEZE', key: '@', runId: null, actorId, createdAt: now, payload: asPayload(payload),
        });
        return { kind: 'FREEZE', key: '@', runId: null };
      }
      if (freeze === undefined) insufficient('尚未独立冻结，拒绝执行');

      if (parsed.kind === 'bind') {
        const sample = freeze.payload.samples.find((item) => item.caseId === parsed.sampleId);
        if (sample === undefined) mismatch(`绑定样本不在冻结集: ${parsed.sampleId}`);
        const arm = freeze.payload.arms.find((item) => item.armId === parsed.armId);
        if (arm === undefined) mismatch(`绑定臂不在冻结集: ${parsed.armId}`);
        const cluster = freeze.payload.clusters.find((item) => item.sampleIds.includes(parsed.sampleId));
        if (cluster === undefined) mismatch(`冻结簇缺样本归属: ${parsed.sampleId}`);
        const pairBinds = state.binds
          .filter((item) => item.payload.sampleId === parsed.sampleId && item.payload.armId === parsed.armId)
          .sort((left, right) => left.payload.attempt - right.payload.attempt);
        if (pairBinds.some((item) => item.payload.attempt === parsed.attempt)) mismatch('绑定序号重复');
        if (parsed.attempt !== pairBinds.length + 1) mismatch(`绑定序号不连续: 期望 ${pairBinds.length + 1}`);
        if (parsed.attempt > 1) {
          const terminalRuns = new Set(state.terminals.map((item) => item.payload.runId));
          for (const prior of pairBinds) {
            if (!terminalRuns.has(prior.payload.runId)) mismatch('前序试次未终结，不得重试');
          }
        }
        if (state.binds.some((item) => item.payload.runId === parsed.runId)) mismatch('runId 已被绑定，不得复用');
        const runFact = requireRunFact(deps.runs.getAndLock(scope, parsed.runId), scope, parsed.runId);
        if (runFact.state !== 'QUEUED' || runFact.launchId !== undefined || runFact.launchCount !== 0) {
          mismatch('仅可绑定真实 QUEUED 且从未启动的 run（重试后伪首次拒绝）');
        }
        assertRunMatchesBinding(runFact, {
          inputDigest: sample.inputDigest, armConfig: arm.config,
          runConfigDigest: sha256Canonical(arm.config),
        });
        if (Date.parse(now) < Date.parse(runFact.createdAt)) mismatch('绑定早于真实 run 创建');
        const key = bindKeyOf(parsed.sampleId, parsed.armId, parsed.attempt);
        append(scope, {
          kind: 'BIND', key, runId: parsed.runId, actorId, createdAt: now,
          payload: asPayload({
            scope, preregistrationDigest: registration.preregistration.preregistrationDigest as string,
            runId: parsed.runId, sampleId: parsed.sampleId, armId: parsed.armId,
            attempt: parsed.attempt, clusterId: cluster.clusterId,
            sourceFamilyId: sample.sourceFamilyId, inputDigest: sample.inputDigest,
            template: sample.template, scenario: sample.scenario,
            armSnapshotDigest: arm.snapshotDigest, runConfigDigest: runFact.configDigest, boundAt: now,
          }),
        });
        return { kind: 'BIND', key, runId: parsed.runId };
      }

      if (parsed.kind === 'collect') {
        const bind = state.binds.find((item) => item.payload.runId === parsed.runId);
        if (bind === undefined) insufficient(`未绑定 run 不可采集终态: ${parsed.runId}`);
        if (state.terminals.some((item) => item.payload.runId === parsed.runId)) sealed('终态事实重复');
        const runFact = requireRunFact(deps.runs.getAndLock(scope, parsed.runId), scope, parsed.runId);
        if (!TERMINAL_STATES.includes(runFact.state as TerminalRunState)) insufficient('真实 run 未到终态');
        if (runFact.terminalAt === null) insufficient('真实 run 终态时刻缺失');
        const stateValue = runFact.state as TerminalRunState;
        if (Date.parse(runFact.terminalAt) < Date.parse(runFact.createdAt)) mismatch('真实 run 终态早于创建');
        if (Date.parse(runFact.terminalAt) < Date.parse(bind.fact.createdAt)) mismatch('真实 run 终态早于绑定');
        if (Date.parse(now) < Date.parse(runFact.terminalAt)) mismatch('采集早于真实终态');
        const arm = freeze.payload.arms.find((item) => item.armId === bind.payload.armId);
        if (arm === undefined) mismatch(`冻结臂缺失: ${bind.payload.armId}`);
        assertRunMatchesBinding(runFact, {
          inputDigest: bind.payload.inputDigest, armConfig: arm.config,
          runConfigDigest: bind.payload.runConfigDigest,
        });
        append(scope, {
          kind: 'TERMINAL', key: parsed.runId, runId: parsed.runId, actorId, createdAt: now,
          payload: asPayload({
            scope, runId: parsed.runId, sampleId: bind.payload.sampleId, armId: bind.payload.armId,
            attempt: bind.payload.attempt, clusterId: bind.payload.clusterId, state: stateValue,
            outcome: outcomeOfTerminal(stateValue), technicalFailure: stateValue !== 'SUCCEEDED',
            terminalAt: runFact.terminalAt, collectedAt: now,
          }),
        });
        return { kind: 'TERMINAL', key: parsed.runId, runId: parsed.runId };
      }

      if (parsed.kind === 'score') {
        const bind = state.binds.find((item) => item.payload.runId === parsed.runId);
        if (bind === undefined) insufficient(`未绑定 run 不可评分: ${parsed.runId}`);
        const terminal = state.terminals.find((item) => item.payload.runId === parsed.runId);
        if (terminal === undefined) insufficient(`无真实终态不可评分: ${parsed.runId}`);
        if (state.scores.some((item) => item.payload.runId === parsed.runId)) sealed('评分事实重复');
        if (actorId === registration.registrantId || actorId === freeze.fact.actorId
            || state.binds.some((item) => item.fact.actorId === actorId)
            || state.terminals.some((item) => item.fact.actorId === actorId)) {
          mismatch('评分者不得是执行/登记/冻结方');
        }
        if (terminal.payload.state !== 'SUCCEEDED' && parsed.passed) mismatch('失败不得记通过');
        if (Date.parse(now) < Date.parse(terminal.fact.createdAt)) mismatch('评分早于终态采集');
        const receiptId = `rcpt-${createHash('sha256').update(`receipt:${parsed.runId}`).digest('hex').slice(0, 24)}`;
        if (state.scores.some((item) => item.payload.receiptId === receiptId)) sealed('评分回执标识冲突');
        append(scope, {
          kind: 'SCORE', key: parsed.runId, runId: parsed.runId, actorId, createdAt: now,
          payload: asPayload({
            scope, receiptId, runId: parsed.runId, sampleId: bind.payload.sampleId,
            armId: bind.payload.armId, attempt: bind.payload.attempt, score: parsed.score,
            passed: parsed.passed, clinicalDegradation: parsed.clinicalDegradation,
            clinicalCriticalError: parsed.clinicalCriticalError, scoredAt: now,
          }),
        });
        return { kind: 'SCORE', key: parsed.runId, runId: parsed.runId, receiptId };
      }

      if (state.binds.length === 0) insufficient('无绑定事实，不可签发安全结论');
      if (actorId === registration.registrantId || actorId === freeze.fact.actorId) {
        mismatch('安全者不得是登记/冻结方');
      }
      for (const bind of state.binds) if (actorId === bind.fact.actorId) mismatch('安全者不得是执行方');
      for (const terminal of state.terminals) if (actorId === terminal.fact.actorId) mismatch('安全者不得是执行方');
      for (const score of state.scores) if (actorId === score.fact.actorId) mismatch('安全者不得是评分方');
      const terminalByRun = new Map(state.terminals.map((item) => [item.payload.runId, item] as const));
      const scoreByRun = new Map(state.scores.map((item) => [item.payload.runId, item] as const));
      let criticalErrors = 0;
      let degraded = false;
      for (const bind of state.binds) {
        const terminal = terminalByRun.get(bind.payload.runId);
        if (terminal === undefined) insufficient(`安全结论未覆盖绑定终态: ${bind.payload.runId}`);
        const score = scoreByRun.get(bind.payload.runId);
        if (score === undefined) insufficient(`安全结论未覆盖绑定评分: ${bind.payload.runId}`);
        if (score.payload.clinicalCriticalError) criticalErrors += 1;
        if (score.payload.clinicalDegradation) degraded = true;
        if (Date.parse(now) < Date.parse(bind.fact.createdAt)
            || Date.parse(now) < Date.parse(terminal.fact.createdAt)
            || Date.parse(now) < Date.parse(score.fact.createdAt)) {
          mismatch('安全签署早于批次事实');
        }
      }
      if (criticalErrors > 0 && parsed.newCriticalClinicalErrors < criticalErrors) {
        mismatch('安全结论不得抹掉已知严重临床错误');
      }
      if (degraded && !parsed.oldScenarioDegradation) mismatch('安全结论不得抹掉已知临床退化');
      const covered = state.binds.map((item) => item.fact.key).sort();
      append(scope, {
        kind: 'SAFETY', key: '@', runId: null, actorId, createdAt: now,
        payload: asPayload({
          scope, newCriticalClinicalErrors: parsed.newCriticalClinicalErrors,
          oldScenarioDegradation: parsed.oldScenarioDegradation, covered, signedAt: now,
        }),
      });
      return { kind: 'SAFETY', key: '@', runId: null };
    });
  }

  return Object.freeze({ execute: run, ports });
}
