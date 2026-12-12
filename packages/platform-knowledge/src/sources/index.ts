/** KNW-20 出口：来源登记、修订换版与分片回链面。 */
export {
  registerSource,
  linkChunkToSource,
  sourceLinksForChunk,
  sourceRevisions,
  type SourceRights,
  type SourceRegistration,
  type SourceRegistrationResult,
  type SourceLinkInput,
  type SourceRegistryError,
  type SourceChangeImpactSink,
} from './registry.js';
