/** L01 反馈账生产写入方（docs/KNOWLEDGE-UPGRADE-PLAN-20261221.md ⑥ Phase 0「反馈账」行）：
 *  dm-dvp 业务检索/引用命中后，为每条命中向平台知识服务反馈账写 RETRIEVED/USED（带真实 runId 审计引用；
 *  RETRIEVED/USED 的服务合同要求 runId，缺省不会写入）。写入通道鸭子类型解析宿主注入的 recordFeedback
 *  （进程内知识服务 facade、worker reader 或测试/HTTP 桩实现同一形状即可）；通道缺席或单条写入失败
 *  不中断检索主流程，但把状态与首个错误码放进工具回执 feedback 字段留痕（不静默吞）。
 *  租户（orgId/region）不由插件自报：插件上下文只有 pluginId/projectId，由通道侧按 Run 绑定盖章。 */
import type { Context } from '@deepseek-ai/cordis';
import { DVP_PLUGIN_ID } from './knowledge-seeds.js';

/** 与 KnowledgeService.recordFeedback(context, principal, input) 兼容的最小形状。 */
export type KnowledgeFeedbackChannel = (
  context: { pluginId: string; projectId?: string },
  principal: { actorId: string; kind: 'service' },
  input: { knowledgeId: string; revision: number; kind: 'RETRIEVED' | 'USED'; runId: string },
) => unknown;

export interface FeedbackOutcome {
  status: 'RECORDED' | 'PARTIAL' | 'CHANNEL_UNAVAILABLE' | 'FAILED';
  requested: number;
  recorded: number;
  duplicates: number;
  code?: string;
}

/** 错误码留痕只取首段稳定代码，不回显完整错误文本（与 HTTP 面同一口径）。 */
const errorCodeOf = (error: unknown): string =>
  (error instanceof Error ? error.message : 'FEEDBACK_WRITE_UNKNOWN').split(':')[0]!.slice(0, 120);

/** 解析宿主注入的反馈写入通道：先看插件知识对象（进程内 facade 透传 recordFeedback），
 *  再看 worker 通道；两者都没有 = 部署未装配反馈写入面（返回 undefined，由调用方留痕）。 */
export function resolveKnowledgeFeedbackChannel(ctx: Context): KnowledgeFeedbackChannel | undefined {
  const candidates: unknown[] = [];
  try { candidates.push((ctx as { clinicalKnowledge?: unknown }).clinicalKnowledge); } catch { /* 未装配 */ }
  try {
    const worker = (ctx as { get?: (id: string) => unknown }).get?.('clinicalWorkerKnowledge');
    if (worker !== undefined) candidates.push(worker);
  } catch { /* 未装配 */ }
  for (const candidate of candidates) {
    const channel = (candidate as { recordFeedback?: unknown } | null)?.recordFeedback;
    if (typeof channel === 'function') return channel as KnowledgeFeedbackChannel;
  }
  return undefined;
}

/** 按命中集合逐条写反馈（RETRIEVED/USED）。绝不抛出：任何失败都折进 outcome 留痕。 */
export async function recordKnowledgeFeedback(
  ctx: Context,
  context: { pluginId: string; projectId?: string },
  runId: string,
  entries: ReadonlyArray<{ knowledgeId: string; revision: number; kind: 'RETRIEVED' | 'USED' }>,
): Promise<FeedbackOutcome> {
  const requested = entries.length;
  if (requested === 0) return { status: 'RECORDED', requested: 0, recorded: 0, duplicates: 0 };
  let channel: KnowledgeFeedbackChannel | undefined;
  try {
    channel = resolveKnowledgeFeedbackChannel(ctx);
  } catch (error) {
    return { status: 'CHANNEL_UNAVAILABLE', requested, recorded: 0, duplicates: 0, code: errorCodeOf(error) };
  }
  if (channel === undefined) {
    return { status: 'CHANNEL_UNAVAILABLE', requested, recorded: 0, duplicates: 0, code: 'FEEDBACK_CHANNEL_UNAVAILABLE' };
  }
  // 幂等折叠：同一目标/同种类在本次命中集合里只写一次（通道侧幂等键仍兜底）。
  const seen = new Set<string>();
  const unique = entries.filter((entry) => {
    const key = `${entry.kind}\u0000${entry.knowledgeId}\u0000${entry.revision}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  let recorded = 0;
  let duplicates = 0;
  let firstCode: string | undefined;
  for (const entry of unique) {
    try {
      const outcome = (await channel(
        context,
        { actorId: DVP_PLUGIN_ID, kind: 'service' },
        { knowledgeId: entry.knowledgeId, revision: entry.revision, kind: entry.kind, runId },
      )) as { duplicate?: boolean } | undefined;
      if (outcome?.duplicate === true) duplicates += 1; else recorded += 1;
    } catch (error) {
      firstCode ??= errorCodeOf(error);
    }
  }
  if (recorded + duplicates === unique.length) return { status: 'RECORDED', requested, recorded, duplicates };
  if (recorded + duplicates > 0) {
    return { status: 'PARTIAL', requested, recorded, duplicates, ...(firstCode !== undefined ? { code: firstCode } : {}) };
  }
  return { status: 'FAILED', requested, recorded, duplicates, ...(firstCode !== undefined ? { code: firstCode } : {}) };
}
