/** WP-B：学习个案投递 sink 的来源事件纯函数（ADR-0005 D2）。
 *
 *  控制面两个真实 sink（DSH bundle 的 cordis.ts 与分进程部署的 bootstrap.ts）构造
 *  sourceEvent 共用本白名单透传：只带 id/摘要形态的标识键与 WP-B 扩展键
 *  （artifactDigest / payloadVersion / semantics），其余键（pluginId / projectId 等）
 *  一律不透传——它们经 context 随行，不进来源事件体。kind 沿用既有投影
 *  （run.unknown 折叠为 run.failed，同一去重键与处置），v1 事件（无扩展键）输出与
 *  既有构造逐键一致，行为不变。不校验重复与形状：信任上游 knowledge-case-payload
 *  的入队校验与权威侧 parseLearningCaseSourceEvent 的界校验（纵深防御）。 */
import type { LearningCaseSourceEvent } from '@ec-clinical/platform-knowledge/learning';
import { projectKnowledgeCaseKind } from '../knowledge-case-payload.js';
import type { KnowledgeCaptureEvent } from '../service.js';

export function toLearningCaseSourceEvent(event: KnowledgeCaptureEvent): LearningCaseSourceEvent {
  return {
    eventId: event.eventId,
    contributor: event.contributor,
    projectionVersion: event.projectionVersion,
    kind: projectKnowledgeCaseKind(event.kind),
    runId: event.runId,
    ...(event.inputDigest !== undefined ? { inputDigest: event.inputDigest } : {}),
    ...(event.artifactDigest !== undefined ? { artifactDigest: event.artifactDigest } : {}),
    ...(event.payloadVersion !== undefined ? { payloadVersion: event.payloadVersion } : {}),
    ...(event.semantics !== undefined ? { semantics: event.semantics } : {}),
  };
}
