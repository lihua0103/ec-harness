// Independently authored synthetic row-marker examples; not derived from a draft or request.
// SafeSeed shape: { knowledgeId, topics, cardMeta, abstraction } — topics are catalogue-owned metadata,
// cardMeta is explicit (KT-1): null = not a scenario card.
import { createApprovedAbstractionChecker } from '../../src/safety.ts';
const base = {applicability:['合成字母列表的重复标记'],method:'重复标记保留所有行；对合成字母列表逐项比较，不删除任何元素。',validationStrategy:'Synthetic output preserves array length and marks equal letters',limitations:['仅合成字母，不处理个案事实'],syntheticCases:[{input:'[a,a,b]',expected:'[true,true,false]'}],version:'1.0.0'};
const revised = {...base,method:'修订后的正文：重复标记保留所有行，使用合成字母计数。',version:'2.0.0'};
export const searchTopics = Object.freeze(['row-logic']);
export const searchChecker = createApprovedAbstractionChecker([
  { abstraction: base, topics: searchTopics },
  { abstraction: revised, topics: searchTopics },
]);
export const searchSeed = (knowledgeId = 'method-a', revision = 1) => ({
  knowledgeId,
  topics: [...searchTopics],
  cardMeta: null,
  abstraction: structuredClone(revision === 2 ? revised : base),
});
