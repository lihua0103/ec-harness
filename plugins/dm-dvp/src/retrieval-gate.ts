/** 写簿 / 写应写清单前的知识检索门禁（A01-01 r8 返工：显式宿主上下文）：
 *  结论只来自宿主在 clinicalKnowledge 上显式声明的只读能力 retrievalContext()——
 *  由平台装配闭包按实际 bindingPath 构造（有绑定=BOUND 走权威绑定 reader；无绑定=宿主
 *  明示 NOT_APPLICABLE）。门禁不读 ctx.clinicalWorkerKnowledge，不得以「reader 读不到」
 *  推断非 Run：宿主未声明能力（裸 service/旧宿主）、能力读取抛错、上下文形状未知——一律
 *  UNVERIFIED 结构化拒绝。工具参数里的 runId 仅做一致性比对（错 id=MISMATCH），非 Run
 *  宿主携带自报 id=UNBOUND 冒认拒绝。受管 Run：读取失败/坏绑定/未知账形状 UNVERIFIED；
 *  0 条 KNOWLEDGE_RETRIEVAL_REQUIRED；≥1 条仅代表「已检索」放行（不代表五主题齐备或采用）。
 *  受管 Run 不受 DSH_DVP_RETRIEVAL_GATE=off 影响（off 通道废止）；pinned 检索口径不变。 */
import type { Context } from '@deepseek-ai/cordis';
import { DvpError } from './parse.js';

export const KNOWLEDGE_RETRIEVAL_REQUIRED = 'KNOWLEDGE_RETRIEVAL_REQUIRED';
export const KNOWLEDGE_RETRIEVAL_UNVERIFIED = 'KNOWLEDGE_RETRIEVAL_UNVERIFIED';
export const KNOWLEDGE_RUN_ID_MISMATCH = 'KNOWLEDGE_RUN_ID_MISMATCH';
export const KNOWLEDGE_RUN_ID_UNBOUND = 'KNOWLEDGE_RUN_ID_UNBOUND';
export const REQUIRED_RETRIEVAL_TOPICS = ['template', 'firewhen', 'protocol', 'uat', 'cases'] as const;

/** 门禁结论：NOT_APPLICABLE=宿主明示非 Run；PASSED=受管 Run 内已核实至少一条检索记录。 */
export type RetrievalGateReceipt =
  | { status: 'NOT_APPLICABLE' }
  | { status: 'PASSED'; runId: string; calls: number };

type UnknownRecord = Record<string, unknown>;

interface RetrievalCallsReader {
  retrievalCalls: (runId: string) => unknown;
}

const asRecord = (value: unknown): UnknownRecord | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as UnknownRecord : undefined;

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

/** 守卫的属性读取：cordis Proxy 对未声明属性会抛错，一律吞掉按缺席处理，不裸读。 */
function safeField(source: unknown, key: string): unknown {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined;
  try {
    return (source as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** 宿主显式检索上下文的读取结果：MISSING=未声明能力；ERROR=声明了但读取抛错（不得当非 Run）。 */
type DeclaredContext =
  | { kind: 'MISSING' }
  | { kind: 'ERROR'; message: string }
  | { kind: 'OK'; value: unknown };

function declaredContextOf(knowledge: unknown): DeclaredContext {
  const factory = safeField(knowledge, 'retrievalContext');
  if (typeof factory !== 'function') return { kind: 'MISSING' };
  try {
    return { kind: 'OK', value: (factory as (this: unknown) => unknown).call(knowledge) };
  } catch (error) {
    return { kind: 'ERROR', message: error instanceof Error ? error.message : String(error) };
  }
}

function readerOf(value: unknown): RetrievalCallsReader | undefined {
  const record = asRecord(value);
  const method = record?.retrievalCalls;
  if (record && typeof method === 'function')
    return { retrievalCalls: (runId: string) => method.call(record, runId) };
  return undefined;
}

/** retrievalCalls 可能返回数组或 {items}（同步或异步）；无法识别形状按无法核实处理。 */
function retrievalCallCount(value: unknown): number | undefined {
  if (Array.isArray(value)) return value.length;
  const record = asRecord(value);
  return record && Array.isArray(record.items) ? record.items.length : undefined;
}

function unverified(runId: string, reason: string): DvpError {
  return new DvpError(
    KNOWLEDGE_RETRIEVAL_UNVERIFIED,
    `KNOWLEDGE_RETRIEVAL_UNVERIFIED：无法核实本 Run（${runId}）的知识检索记录（${reason}），拒绝写簿/应写清单。`,
  );
}

/** 非 Run 宿主携带调用方自报 runId：按冒认拒绝，绝不用它查账或认身份。 */
function impersonated(modelId: string): DvpError {
  return new DvpError(
    KNOWLEDGE_RUN_ID_UNBOUND,
    `KNOWLEDGE_RUN_ID_UNBOUND：本宿主没有 Run 绑定，不接受调用方自报 runId（${modelId}）作为身份；`
      + '受管知识检索只在 Run 绑定内进行，不提供活库回落。',
  );
}

/** 门禁入口（A01-01 r8 显式宿主上下文契约）：返回结构化结论；拒绝情形抛结构化 DvpError，
 *  不静默放行、不吞错降级、不得把未知宿主/能力异常当成非 Run。ctx 仅保留签名兼容，不再读取。 */
export async function assertRetrievalGateRecorded(input: {
  knowledge: unknown;
  ctx: Context;
  runId?: unknown;
}): Promise<RetrievalGateReceipt> {
  void input.ctx;
  const modelId = nonEmptyString(input.runId);
  // 1. 只信宿主显式声明：MISSING=未知宿主（裸 service/旧宿主）拒绝；ERROR=能力异常拒绝，均不得 NA。
  const declared = declaredContextOf(input.knowledge);
  if (declared.kind === 'MISSING')
    throw unverified('(未知宿主)', '宿主知识对象未声明 retrievalContext 只读能力（不以读取失败推断非 Run）');
  if (declared.kind === 'ERROR')
    throw unverified('(宿主能力异常)', `宿主检索上下文读取失败：${declared.message}`);
  // 2. 上下文形状未知拒绝（status 只允许 NOT_APPLICABLE / BOUND）。
  const context = asRecord(declared.value);
  if (!context || (context.status !== 'NOT_APPLICABLE' && context.status !== 'BOUND'))
    throw unverified('(未知宿主)', '宿主检索上下文形状未知（status 必须为 NOT_APPLICABLE 或 BOUND）');
  // 3. 宿主明示非 Run：无自报 id 才是 NOT_APPLICABLE；带自报 id 仍按冒认拒绝。
  if (context.status === 'NOT_APPLICABLE') {
    if (modelId !== undefined) throw impersonated(modelId);
    return { status: 'NOT_APPLICABLE' };
  }
  // 4. BOUND：身份只取宿主声明的绑定 runId；绑定缺失（空 runId）fail-closed。
  const boundRunId = nonEmptyString(context.runId);
  if (boundRunId === undefined) {
    if (modelId !== undefined) throw impersonated(modelId);
    throw unverified('(绑定不可用)', '宿主声明的绑定上下文未提供有效 runId（绑定缺失或已失效）');
  }
  // 5. 参数 id 仅比对：与绑定身份不一致直接拒绝，绝不改用参数 id 查账。
  if (modelId !== undefined && modelId !== boundRunId) {
    throw new DvpError(
      KNOWLEDGE_RUN_ID_MISMATCH,
      `KNOWLEDGE_RUN_ID_MISMATCH：工具参数 runId（${modelId}）与 Run 绑定（${boundRunId}）不一致；`
        + '身份以 Run 绑定为准，请使用当前 Run 的真实 runId。',
    );
  }
  // 6. 账只按绑定 runId 读：优先宿主上下文自带的绑定-only retrievalCalls，其次知识对象同名方法。
  const account: RetrievalCallsReader | undefined = typeof context.retrievalCalls === 'function'
    ? { retrievalCalls: (runId: string) => (context.retrievalCalls as (runId: string) => unknown)(runId) }
    : readerOf(input.knowledge);
  if (!account) throw unverified(boundRunId, '宿主检索上下文与知识对象均未提供 retrievalCalls');
  let count: number | undefined;
  try {
    count = retrievalCallCount(await account.retrievalCalls(boundRunId));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw unverified(boundRunId, `读取检索记录失败：${message}`);
  }
  if (count === undefined) throw unverified(boundRunId, '检索记录响应形状无效');
  if (count >= 1) return { status: 'PASSED', runId: boundRunId, calls: count };
  throw new DvpError(
    KNOWLEDGE_RETRIEVAL_REQUIRED,
    `KNOWLEDGE_RETRIEVAL_REQUIRED：写簿/应写清单前必须先完成知识检索——用 dm_dvp_methods 按 `
      + `${REQUIRED_RETRIEVAL_TOPICS.join('、')} 五个主题各检索一次（当前 Run：${boundRunId}），`
      + '再用 platform_knowledge_search 按本项目场景补充检索。已有 ≥1 条仅证明已检索，'
      + '不证明五主题齐备或知识采用。',
  );
}
