/** 编排计划摘要（orchestration-plan-digest）：计划文档的规范 JSON 与其 sha256 摘要，供
 *  orchestration_plans 落库时 document 与 digest 两列共用同一字节序列——同一份计划无论键序
 *  如何变化都得到同一摘要。规范 JSON 复用 store 的 canonical（键排序、无空格），不引入新依赖。 */
import { createHash } from 'node:crypto';
import type { OrchestrationPlan } from '@ec-clinical/platform-runtime';
import { canonical } from './store.js';

/** 用途：把计划文档序列化为规范 JSON（键排序、无空格），落库 document 列与摘要计算共用。
 *  参数：plan 为编排计划文档。
 *  返回：规范 JSON 文本。 */
export const planCanonicalJson = (plan: OrchestrationPlan): string => canonical(plan);

/** 用途：计算计划文档规范 JSON 的 sha256 十六进制摘要。
 *  参数：plan 为编排计划文档。
 *  返回：64 位小写十六进制摘要。 */
export const planDigestOf = (plan: OrchestrationPlan): string =>
  createHash('sha256').update(planCanonicalJson(plan), 'utf8').digest('hex');
