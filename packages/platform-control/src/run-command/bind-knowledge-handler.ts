/** 运行的知识绑定命令处理器（run.bind-knowledge）：把「异步取绑定 → 写回 Run → 失败关闭」
 *  的判定写成端口式纯编排。命令正文版本化并带 sha256 摘要；处理前先验本方服务身份，身份
 *  缺失或被拒一律重试而不触碰绑定服务；绑定不可用重试、结果无效即把 Run 结为失败；已转
 *  死信的绑定命令在派发截止后把仍在排队的 Run 关闭。只依赖端口与身份内核，不接触存储，
 *  也不读系统时钟。 */
import { createHash } from 'node:crypto';
import type { ServicePresentation, ServiceTrust } from '@ec-clinical/platform-identity/enterprise';
import { verifyServiceCall } from '../identity/service-presentation.js';
import { PlatformError } from '../registry.js';
import type { RunCommandMessage } from '../command-outbox-store.js';
import type { RunCommandHandler, RunCommandOutcome } from './run-command-processor.js';
import type { RunKnowledgeBindingRequest, RunKnowledgeBindingResult } from '../service.js';

/** run.bind-knowledge 的 kind 标识；入队与登记处理器两侧共用同一常量。 */
export const BIND_KNOWLEDGE_KIND = 'run.bind-knowledge';

/** 命令正文的 schema 版本；encode 写入、decode 校验，防止跨版本误读。 */
const PAYLOAD_SCHEMA = 'dsh.run-command/1';

/** 命令版本号；与 schema 的 /1 对应，入队时写入 payload_version。 */
const PAYLOAD_VERSION = 1;

/** 解码失败、身份缺失与结果无效共用的落定错误码；全大写下划线，进命令 lastError 或 Run 失败原因。 */
const FORMAT_INVALID = 'RUN_COMMAND_FORMAT_INVALID';
const BINDING_UNAVAILABLE = 'RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE';
const BINDING_INVALID = 'RUN_KNOWLEDGE_BINDING_INVALID';
/** 归属核对失败：绑定自带 orgId 与命令租户不符时的失败关闭码。 */
const BINDING_SCOPE_MISMATCH = 'RUN_KNOWLEDGE_BINDING_SCOPE_MISMATCH';
/** 命令缺租户（C-48）：入队必须带 tenantId，正文缺失时失败关闭，绝不发起远端绑定调用。 */
const BINDING_TENANT_MISSING = 'RUN_KNOWLEDGE_BINDING_TENANT_MISSING';

/** 命令正文的封闭形状：schema 与 kind 固定，写回 Run 时按 expectedRevision 做 CAS。
 *  tenantId 由入队侧从可信 principal.orgId 按本地租户规则带入并持久化在正文里；写回时租户
 *  只取这里（持久 message），不取认领 worker 的身份，旧无租户正文缺省按失败关闭处理。 */
export interface BindKnowledgePayload {
  schema: 'dsh.run-command/1';
  kind: 'run.bind-knowledge';
  runId: string;
  expectedRevision: number;
  tenantId?: string;
  request: RunKnowledgeBindingRequest;
}

/** encodeBindCommand 的产物：入队时逐字写入 run_command_outbox 的同名列。 */
export interface EncodedBindCommand {
  /** 规范化 JSON（键名排序、无 undefined 字段）。 */
  payload: string;
  /** 规范化正文的 sha256 十六进制摘要。 */
  payloadDigest: string;
  payloadVersion: number;
}

/** 一次绑定尝试的三种落点：拿到绑定、服务暂不可用（重试）、结果无效（失败关闭）。 */
export type BindAttempt =
  | { kind: 'bound'; binding: RunKnowledgeBindingResult }
  | { kind: 'unavailable'; detail: string }
  | { kind: 'invalid'; code: string };

/** 写回 Run 的结果；任何取值命令都算 DONE，差别只体现在审计里。 */
export type BindApplyResult = 'APPLIED' | 'STALE' | 'RUN_NOT_FOUND' | 'RUN_NOT_QUEUED';

/** 绑定命令处理器需要的端口；bind 与身份内核由部署方注入，时间与退避不取系统时钟。 */
export interface BindKnowledgeHandlerPorts {
  /** 向绑定服务取一次固定绑定；调用方保证此时本方服务身份已通过内核校验。 */
  bind(request: RunKnowledgeBindingRequest): BindAttempt | Promise<BindAttempt>;
  /** 本方服务认证器；未配置时返回 undefined，命令按服务不可用重试。 */
  presentation(): ServicePresentation | undefined;
  /** 身份内核的信任配置（受众、可信上游、接受的用途）。 */
  trust(): ServiceTrust;
  /** 本方调用绑定服务的用途声明。 */
  purpose(): string;
  /** 把绑定写回 Run（按 expectedRevision 做 CAS）；结果如实返回，不抛异常。 */
  applyBinding(runId: string, expectedRevision: number, binding: RunKnowledgeBindingResult): BindApplyResult;
  /** 把仍排队的 Run 结为失败；code 为失败原因，expectedRevision 做 CAS。 */
  failRun(runId: string, code: string, expectedRevision: number): void;
  /** 追加一条审计事件；event 字段为事件名，其余为上下文。 */
  audit(event: Record<string, unknown>): void;
  /** 第 attempts 次失败后的退避毫秒数。 */
  backoffMs(attempts: number): number;
  /** 当前 ISO 时刻；同一 tick 内的决策共用同一时刻。 */
  now(): string;
}

/** 失败关闭清理需要的端口：死信里的绑定命令与 Run 的当前状态。 */
export interface BindKnowledgeSweepPorts {
  /** 至多 limit 条 DEAD 的绑定命令。 */
  deadBindCommands(limit: number): RunCommandMessage[];
  /** Run 的当前状态与修订；不存在返回 undefined。 */
  runStateAndRevision(runId: string): { state: string; revision: number } | undefined;
  /** 把仍排队的 Run 结为失败。 */
  failRun(runId: string, code: string, expectedRevision: number): void;
  /** 追加一条审计事件。 */
  audit(event: Record<string, unknown>): void;
}

/** 规范化 JSON：对象按键名排序、丢弃 undefined 字段，数组保序；同一数据得到同一字节串。 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
}

/** 文本的 sha256 十六进制摘要。 */
function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** ISO 时刻加毫秒；now 由端口给出，纯计算不读时钟。 */
function addMilliseconds(now: string, milliseconds: number): string {
  return new Date(Date.parse(now) + milliseconds).toISOString();
}

/** 组装一次重试结果：下次时刻 = now + backoffMs(attempts)，lastError 截断到前 500 字。 */
function retryOutcome(ports: BindKnowledgeHandlerPorts, message: RunCommandMessage, lastError: string): RunCommandOutcome {
  return {
    retry: {
      nextAttemptAt: addMilliseconds(ports.now(), ports.backoffMs(message.attempts)),
      lastError: lastError.slice(0, 500),
    },
  };
}

/** 受控 JSON 解析：坏正文折算为 RUN_COMMAND_FORMAT_INVALID，不向外漏裸 SyntaxError。
 *  错误消息以错误码开头，断言与日志都能只凭消息定位到码。 */
function parseJson(payload: string): unknown {
  try {
    return JSON.parse(payload) as unknown;
  } catch {
    throw new PlatformError(FORMAT_INVALID, `${FORMAT_INVALID}: payload is not valid JSON`);
  }
}

/** 校验并还原绑定命令正文：schema、kind 或关键字段不符抛 RUN_COMMAND_FORMAT_INVALID。
 *  错误消息以错误码开头，断言与日志都能只凭消息定位到码。 */
function parseBindPayload(value: unknown): BindKnowledgePayload {
  if (typeof value !== 'object' || value === null) {
    throw new PlatformError(FORMAT_INVALID, `${FORMAT_INVALID}: payload is not an object`);
  }
  const candidate = value as Partial<BindKnowledgePayload>;
  if (candidate.schema !== PAYLOAD_SCHEMA) {
    throw new PlatformError(FORMAT_INVALID, `${FORMAT_INVALID}: unexpected schema ${String(candidate.schema)}`);
  }
  if (candidate.kind !== BIND_KNOWLEDGE_KIND) {
    throw new PlatformError(FORMAT_INVALID, `${FORMAT_INVALID}: unexpected kind ${String(candidate.kind)}`);
  }
  if (
    typeof candidate.runId !== 'string' ||
    typeof candidate.expectedRevision !== 'number' ||
    typeof candidate.request !== 'object' ||
    candidate.request === null
  ) {
    throw new PlatformError(FORMAT_INVALID, `${FORMAT_INVALID}: payload fields missing`);
  }
  // 租户是可选列（旧无租户正文按失败关闭处理），但出现就必须是非空且无前后空白的文本。
  if (
    candidate.tenantId !== undefined &&
    (typeof candidate.tenantId !== 'string' ||
      candidate.tenantId.length === 0 ||
      candidate.tenantId.trim() !== candidate.tenantId)
  ) {
    throw new PlatformError(FORMAT_INVALID, `${FORMAT_INVALID}: payload tenantId invalid`);
  }
  return candidate as BindKnowledgePayload;
}

/** 编码一条绑定命令：正文规范化为 JSON，摘要取其 sha256，版本号随 schema 固定。
 *  C-48：入队侧强制 tenantId 必填——缺失即抛 RUN_COMMAND_FORMAT_INVALID，不允许落出
 *  无租户绑定命令。 */
export function encodeBindCommand(payload: BindKnowledgePayload): EncodedBindCommand {
  if (typeof payload.tenantId !== 'string' || payload.tenantId.trim() === '') {
    throw new PlatformError(FORMAT_INVALID, `${FORMAT_INVALID}: payload tenantId required`);
  }
  const encoded = canonicalJson(payload);
  return { payload: encoded, payloadDigest: sha256Hex(encoded), payloadVersion: PAYLOAD_VERSION };
}

/** 解码一条绑定命令消息：摘要先于解析校验，不符即拒收；返回结构完整的正文。 */
export function decodeBindCommand(message: RunCommandMessage): BindKnowledgePayload {
  if (sha256Hex(message.payload) !== message.payloadDigest) {
    throw new PlatformError(FORMAT_INVALID, `${FORMAT_INVALID}: payload digest mismatch`);
  }
  return parseBindPayload(parseJson(message.payload));
}

/** 本方服务身份判定：无认证器返回服务不可用码，内核拒绝返回其拒绝码，接受返回 undefined。
 *  结论同时带授权决策号（IDN-04），供控制面审计与知识侧对账到同一次判定。 */
function selfIdentityDenial(ports: BindKnowledgeHandlerPorts): { denial?: string; decisionId: string } {
  const presentation = ports.presentation();
  if (presentation === undefined) return { denial: BINDING_UNAVAILABLE, decisionId: '' };
  // 与下游其他服务间调用共用同一验身实现（IDN-04）：身份/委托/可见性/区域用途/撤回。
  const decision = verifyServiceCall({
    presentation,
    trust: ports.trust(),
    request: { purpose: ports.purpose(), at: ports.now() },
  });
  return decision.accepted
    ? { decisionId: decision.decisionId }
    : { denial: decision.code, decisionId: decision.decisionId };
}

/** 处置一条解码成功的命令：不可用重试、无效关闭 Run、取得绑定则写回并审计；写回结果不影响 DONE。
 *  审计带授权决策号（IDN-04），与知识侧记录同号即可对账。 */
async function settleBinding(
  ports: BindKnowledgeHandlerPorts,
  message: RunCommandMessage,
  payload: BindKnowledgePayload,
  authorizationDecisionId: string,
): Promise<RunCommandOutcome> {
  // C-48：租户缺失直接失败关闭（failRun），绝不带着未知归属发起远端绑定调用；
  // 旧无租户正文由此统一落失败，而不是跳过归属核对后放行。
  if (payload.tenantId === undefined || payload.tenantId.trim() === '') {
    ports.failRun(payload.runId, BINDING_TENANT_MISSING, payload.expectedRevision);
    ports.audit({
      event: 'RUN_KNOWLEDGE_BINDING_FAILED_CLOSED',
      messageId: message.messageId,
      runId: message.runId,
      code: BINDING_TENANT_MISSING,
      authorizationDecisionId,
    });
    return 'DONE';
  }
  // 远端调用前的归属校验：请求声明了企业 org 时必须与命令租户一致，不符失败关闭且不发起
  // 远端绑定（以免错误范围产生跨租户绑定）。
  const scopeOrgId = payload.request.scope.orgId;
  if (scopeOrgId !== undefined && payload.tenantId !== undefined && scopeOrgId !== payload.tenantId) {
    ports.failRun(payload.runId, BINDING_SCOPE_MISMATCH, payload.expectedRevision);
    ports.audit({
      event: 'RUN_KNOWLEDGE_BINDING_FAILED_CLOSED',
      messageId: message.messageId,
      runId: message.runId,
      code: BINDING_SCOPE_MISMATCH,
      authorizationDecisionId,
    });
    return 'DONE';
  }
  const attempt = await ports.bind(payload.request);
  if (attempt.kind === 'unavailable') return retryOutcome(ports, message, attempt.detail);
  if (attempt.kind === 'invalid') {
    // 无效结果失败关闭：拒绝码如实进失败原因（去空白后非空才用，空白回退到通用码）。
    const code = attempt.code.trim().length > 0 ? attempt.code : BINDING_INVALID;
    ports.failRun(payload.runId, code, payload.expectedRevision);
    ports.audit({
      event: 'RUN_KNOWLEDGE_BINDING_FAILED_CLOSED',
      messageId: message.messageId,
      runId: message.runId,
      code: attempt.code,
      authorizationDecisionId,
    });
    return 'DONE';
  }
  // 归属核对：绑定自带 orgId 时必须与命令租户一致（跨租户绑定失败关闭），不写回、不误报 APPLIED。
  const boundOrgId = attempt.binding.scope?.orgId;
  if (boundOrgId !== undefined && payload.tenantId !== undefined && boundOrgId !== payload.tenantId) {
    ports.failRun(payload.runId, BINDING_SCOPE_MISMATCH, payload.expectedRevision);
    ports.audit({
      event: 'RUN_KNOWLEDGE_BINDING_FAILED_CLOSED',
      messageId: message.messageId,
      runId: message.runId,
      code: BINDING_SCOPE_MISMATCH,
      authorizationDecisionId,
    });
    return 'DONE';
  }
  const applyResult = ports.applyBinding(payload.runId, payload.expectedRevision, attempt.binding);
  ports.audit({
    event: 'RUN_KNOWLEDGE_BINDING_APPLIED',
    messageId: message.messageId,
    runId: message.runId,
    applyResult,
    authorizationDecisionId,
  });
  return 'DONE';
}

/** 创建绑定命令处理器：拒收判死、身份不通过重试且不触碰绑定服务，其余按绑定尝试落定。 */
export function createBindKnowledgeHandler(ports: BindKnowledgeHandlerPorts): RunCommandHandler {
  return async (message) => {
    let payload: BindKnowledgePayload;
    try {
      payload = decodeBindCommand(message);
    } catch (error) {
      ports.audit({
        event: 'RUN_COMMAND_REJECTED',
        messageId: message.messageId,
        runId: message.runId,
        code: error instanceof PlatformError ? error.code : FORMAT_INVALID,
      });
      return 'DEAD';
    }
    const identity = selfIdentityDenial(ports);
    if (identity.denial !== undefined) {
      // IDN-04：拒绝单独记一条带决策号的审计（成功路径把决策号并入既有审计，不另起事件）。
      ports.audit({
        event: 'RUN_KNOWLEDGE_BINDING_IDENTITY_DENIED',
        messageId: message.messageId,
        runId: message.runId,
        code: identity.denial,
        authorizationDecisionId: identity.decisionId,
      });
      return retryOutcome(ports, message, identity.denial);
    }
    return settleBinding(ports, message, payload, identity.decisionId);
  };
}

/** 失败关闭已转死信的绑定命令：Run 仍在 QUEUED 才结为服务不可用并审计，其余一律跳过。
 *  返回实际关闭的 Run 条数；副作用全部经由端口发生。 */
export async function failClosedDeadBindCommands(ports: BindKnowledgeSweepPorts, limit: number): Promise<number> {
  let failed = 0;
  for (const message of ports.deadBindCommands(limit)) {
    if (message.kind !== BIND_KNOWLEDGE_KIND) continue;
    const run = ports.runStateAndRevision(message.runId);
    if (run === undefined || run.state !== 'QUEUED') continue;
    ports.failRun(message.runId, BINDING_UNAVAILABLE, run.revision);
    ports.audit({
      event: 'RUN_KNOWLEDGE_BINDING_DEAD_LETTERED',
      messageId: message.messageId,
      runId: message.runId,
    });
    failed += 1;
  }
  return failed;
}
