/** 测试夹具：按旧 capture 语义把一个 SafeSeed 直接落为旧库 CANDIDATE（不改生产 API）。
 *  仅用于仍以旧 store 为夹具的控制面集成测试（bootstrap / 发布撤回 / 运行绑定等）。
 *  V2.1 生产链路只走统一知识库；此夹具不进入产品代码。 */
import { normalizeDraft, type KnowledgeDraft } from '@ec-clinical/platform-knowledge/schema';
import type { SafeSeed } from '@ec-clinical/platform-knowledge/safety';
import type { KnowledgeService } from '@ec-clinical/platform-knowledge';

type StoredRecord = { knowledgeId: string; revision: number; contentDigest: string; claims?: string[] };

export function captureSyntheticSeed(
  knowledge: KnowledgeService,
  context: { pluginId: string; orgId?: string; region?: string; projectId?: string },
  seed: SafeSeed,
): StoredRecord {
  const a = seed.abstraction;
  const draft = normalizeDraft({
    knowledgeId: seed.knowledgeId,
    scope: 'plugin',
    pluginId: context.pluginId,
    ...(context.orgId !== undefined ? { orgId: context.orgId } : {}),
    ...(context.region !== undefined ? { region: context.region } : {}),
    kind: 'technical_method',
    title: `Safe abstraction ${a.version}`,
    problemSignal: a.applicability.join('\n'),
    cause: 'Checked reusable abstraction; not a source incident record.',
    method: a.method,
    scenarios: [],
    edc: [],
    topics: [...seed.topics],
    preconditions: [...a.applicability],
    notApplicable: a.limitations,
    counterexamples: a.syntheticCases.map((c) => JSON.stringify(c)),
    sources: ['safe-abstraction/synthetic-cases'],
    claims: [a.validationStrategy],
    ...(seed.cardMeta ? { cardMeta: seed.cardMeta } : {}),
  } as KnowledgeDraft);
  const store = (knowledge as unknown as {
    store: { transaction<T>(fn: () => T): T; insert(value: KnowledgeDraft, expectedRevision: number): StoredRecord };
  }).store;
  return store.transaction(() => store.insert(draft, 0));
}
