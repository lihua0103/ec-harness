import type { Context } from '@deepseek-ai/cordis';
import type {} from '@ec-clinical/platform-knowledge/cordis';
import { EDC_BUILD_PLUGIN_ID } from './knowledge-seeds.js';

// Match knowledge/manifest.json. Retrieval is advisory and never mutates a BuildSpec.
const topics = {
  compile: ['edc-build', 'database-design', 'als'],
  reconcile: ['edc-build', 'database-design', 'convention'],
  benchmark: ['edc-build', 'convention'],
};

export function reviewMethods(
  getReader: () => Pick<Context['clinicalWorkerKnowledge'], 'read'> | undefined,
  task: keyof typeof topics,
  family: string,
) {
  const unavailable = { status: 'UNAVAILABLE', fallback: 'NONE', items: [] };
  try {
    const found = getReader()?.read(EDC_BUILD_PLUGIN_ID, [...topics[task]]);
    if (!found) return unavailable;
    const items = found
      .filter((entry) => entry.edcFamilies.includes(family) || entry.edcFamilies.includes('any'))
      .filter((entry) => JSON.stringify(entry).length <= 4096)
      .slice(0, 5)
      .map(({ knowledgeId, revision, contentDigest, method, preconditions, notApplicable }) =>
        ({ knowledgeId, revision, contentDigest, method, preconditions, notApplicable }));
    return { status: items.length ? 'PINNED' : 'NO_MATCH', fallback: 'NONE', items,
      notice: '仅供人工复核。未修改构建规格或裁决，检索命中不代表已采用或已验证。' };
  } catch {
    return unavailable;
  }
}

/** 远端消费与内嵌消费共享话题和展示约束，中心失联只报告不可用。 */
export async function reviewConsumerMethods(
  read: (plugin: string, topics: string[], family: string) =>
    Promise<ReturnType<Context['clinicalWorkerKnowledge']['read']>>,
  task: keyof typeof topics,
  family: string,
) {
  try {
    const items = await read(EDC_BUILD_PLUGIN_ID, [...topics[task]], family);
    return reviewMethods(() => ({ read: () => items }), task, family);
  } catch { return reviewMethods(() => undefined, task, family); }
}
