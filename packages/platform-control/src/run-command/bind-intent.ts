/** Run 创建的知识绑定意图判定（bind-intent）：按部署策略、训练臂模式与知识插件声明，判定
 *  创建路径要落什么——同步本地绑定（LOCAL）、不涉及绑定（NONE）、还是只入队异步绑定命令
 *  （COMMAND，绑定写回后才补派发消息）。纯函数：不读配置、不碰存储、不抛异常。 */
import type { KnowledgeBindingPolicy } from '../service.js';

/** 创建路径的绑定意图：LOCAL 走现状同步直绑、NONE 无知识插件不涉及绑定、COMMAND 只入队
 *  run.bind-knowledge 命令、派发消息延迟到绑定写回同一事务。 */
export type BindIntent = 'LOCAL' | 'NONE' | 'COMMAND';

/** 判定输入：部署策略必给；训练臂模式与知识插件 ID 由调用方按 Run 的声明传入。 */
export interface BindIntentInput {
  policy: KnowledgeBindingPolicy;
  knowledgeMode?: string;
  pluginId?: string;
}

/** 判定规则（优先级从上到下，缺省行为与现状一致）：
 *  - knowledgeMode 为 'OFF' → LOCAL（训练臂本地知识，与插件无关）；
 *  - 没有 pluginId → NONE（应用不声明知识，不涉及绑定）；
 *  - policy 为 'development-double' → LOCAL（现状双写直绑）；
 *  - 'service' 与 'unconfigured' → COMMAND（异步绑定，绑定写回后才派发）。 */
export function bindIntentOf({ policy, knowledgeMode, pluginId }: BindIntentInput): BindIntent {
  if (knowledgeMode === 'OFF') return 'LOCAL';
  if (pluginId === undefined || pluginId.trim().length === 0) return 'NONE';
  if (policy === 'development-double') return 'LOCAL';
  return 'COMMAND';
}
