/** 统一知识库 Worker 步骤钩子（M3 / D05）：
 *  在受控 worker 运行（有 runBindingFile）中，于首个模型步骤前只做一件事——按绑定文件登记任务范围
 *  （bindTask / 冻结发布版本与适用快照）。不构造模板查询、不预取检索、不写默认拒用、不自动闭合决策点；
 *  检索、采用、引用、提议、报告缺口均由模型自主通过统一知识工具完成，未声明采用记为未知。
 *  钩子失败绝不阻断/改写 agent 步骤本身。 */
import { readFileSync } from 'node:fs';
import type { KnowledgeService } from '../service.js';

interface HookContext {
  on?: (name: string, listener: (...args: unknown[]) => unknown) => unknown;
  effect?: (action: () => unknown) => unknown;
}

interface BindingHead {
  runId: string;
  pluginId: string;
  scenario?: string;
  orgId: string;
  region: string;
  edc?: string;
}

function readBindingHead(bindingPath: string): BindingHead | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(bindingPath, 'utf8')); } catch { return undefined; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const raw = parsed as { runId?: unknown; context?: Record<string, unknown> };
  const context = raw.context && typeof raw.context === 'object' && !Array.isArray(raw.context) ? raw.context : undefined;
  if (typeof raw.runId !== 'string' || !raw.runId.trim() || !context || typeof context.pluginId !== 'string' || !context.pluginId.trim()) {
    return undefined;
  }
  const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
  return {
    runId: raw.runId.trim(),
    pluginId: context.pluginId.trim(),
    ...(text(context.scenario) ? { scenario: text(context.scenario)! } : {}),
    orgId: text(context.orgId) ?? 'default',
    region: text(context.region) ?? 'default',
    ...(text(context.edc) ? { edc: text(context.edc)! } : {}),
  };
}

/** 挂载统一知识库步骤钩子；返回卸载函数。无 bindingPath、无事件面或钩子异常时不生效。 */
export function attachUnifiedKnowledgeHooks(
  ctx: unknown,
  service: KnowledgeService,
  bindingPath: string | undefined,
  options: { enabled?: boolean } = {},
): () => void {
  if (options.enabled === false || !bindingPath) return () => {};
  const eventCtx = ctx as HookContext;
  if (typeof eventCtx.on !== 'function') return () => {};
  const boundRuns = new Set<string>();
  const handler = async (payload: unknown, next: () => Promise<unknown>): Promise<unknown> => {
    const decision = await next();
    try {
      const head = readBindingHead(bindingPath);
      if (head && head.scenario && !boundRuns.has(head.runId)) {
        boundRuns.add(head.runId);
        if (boundRuns.size > 256) {
          const oldest = boundRuns.values().next().value;
          if (oldest !== undefined) boundRuns.delete(oldest);
        }
        try {
          const runtime = service.sharedUnifiedRuntime({ orgId: head.orgId, region: head.region });
          // D05：钩子只登记任务范围（冻结发布版本与快照）；不预取、不写采用、不闭合决策点。
          runtime.bindTask({
            runId: head.runId, pluginId: head.pluginId, scenario: head.scenario,
            ...(head.edc ? { targetEdc: head.edc } : {}),
          });
        } catch { /* 钩子失败不阻断任务；后续检索按需绑定或如实报告不可用 */ }
      }
    } catch { /* 钩子异常不得阻断 agent 步骤 */ }
    return decision;
  };
  let dispose: unknown;
  try {
    // 不阻塞模型步骤：等待 next() 的决策返回值原样透传。
    dispose = eventCtx.on('agent/pre-step', handler as (...args: unknown[]) => unknown);
  } catch {
    return () => {};
  }
  const unsubscribe = () => {
    if (typeof dispose === 'function') {
      try { (dispose as () => void)(); } catch { /* ignore */ }
    }
  };
  if (typeof eventCtx.effect === 'function') {
    try { eventCtx.effect(() => unsubscribe); } catch { /* ignore */ }
  }
  return unsubscribe;
}
