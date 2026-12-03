// Independently authored synthetic identity-function catalogue. Never approve incoming drafts.
// SafeSeed shape: { knowledgeId, topics, cardMeta, abstraction } — topics are catalogue-owned metadata,
// cardMeta is explicit (KT-1): null = not a scenario card.
import { createApprovedAbstractionChecker } from '../../src/safety.ts';
const base = {applicability:['Synthetic identity-function values'],method:'Return the synthetic input unchanged',validationStrategy:'claim-a',limitations:['No assertion about real-world records'],syntheticCases:[{input:'alpha',expected:'alpha'}],version:'1.0.0'};
const revised = {...base,method:'Return the synthetic input unchanged using revision two',version:'2.0.0'};
export const receiptTopics = Object.freeze(['synthetic.receipt']);
export const receiptChecker = createApprovedAbstractionChecker([
  { abstraction: base, topics: receiptTopics },
  { abstraction: revised, topics: receiptTopics },
]);
export const receiptSeed = (knowledgeId, revision = 1) => ({
  knowledgeId,
  topics: [...receiptTopics],
  cardMeta: null,
  abstraction: structuredClone(revision === 2 ? revised : base),
});
