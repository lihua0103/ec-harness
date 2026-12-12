/** EDC 适配器契约（TRN-04）：族注册表之上按族绑定适配器；族归一沿用注册表口径，
 *  未知族仍按 EDC_FAMILY_UNKNOWN 拒写，收窄转调 filterKnowledgeByEdc（不新造判定）。 */
import {
  EDC_FAMILIES_V1,
  createEdcFamilyRegistry,
  type EdcFamilyDefinition,
} from './edc-families.js';
import {
  filterKnowledgeByEdc,
  type EdcApplicabilityCard,
  type EdcFilterResult,
  type EdcProjectContext,
} from './edc-narrowing.js';
import { resolveNarrowingContext } from './profile-guard.js';
import type { ProjectProfile } from '../profile/project-profile.js';
import type { KnowledgeContext } from '../schema.js';

/** 单族适配器：familyId 为归一后的规范 id，narrow 与项目收窄同一判定口径。 */
export interface EdcAdapter {
  readonly familyId: string;
  readonly names: { zh: string; en: string };
  normalizeFamily(value: string): string;
  narrow<T extends EdcApplicabilityCard>(records: readonly T[], project: EdcProjectContext): EdcFilterResult<T>;
}

/** 适配器注册表：families 列出规范族 id，adapterFor 按 id/别名取适配器，
 *  adapterForProfile 按项目档案（优先）或上下文解析族；解析不出族时返回 null。 */
export interface EdcAdapterRegistry {
  families(): readonly string[];
  adapterFor(familyId: string): EdcAdapter;
  adapterForProfile(profile: ProjectProfile | null, context: KnowledgeContext): EdcAdapter | null;
}

/** 从族定义创建适配器注册表；缺省即 KNW-02 九族。未知族只在 normalize 时抛 EDC_FAMILY_UNKNOWN。 */
export function createEdcAdapterRegistry(families: readonly EdcFamilyDefinition[] = EDC_FAMILIES_V1): EdcAdapterRegistry {
  const registry = createEdcFamilyRegistry(families);
  // 以注册表归一后的 id 为键，别名与大小写写法都落到同一族定义。
  const definitionById = new Map(families.map((family) => [registry.normalize(family.id), family]));

  function adapterFor(familyId: string): EdcAdapter {
    const id = registry.normalize(familyId);
    const definition = definitionById.get(id);
    return {
      familyId: id,
      names: { zh: definition?.names.zh ?? id, en: definition?.names.en ?? id },
      normalizeFamily: (value: string) => registry.normalize(value),
      narrow: <T extends EdcApplicabilityCard>(records: readonly T[], project: EdcProjectContext) =>
        filterKnowledgeByEdc(records, project),
    };
  }

  function adapterForProfile(profile: ProjectProfile | null, context: KnowledgeContext): EdcAdapter | null {
    const project = resolveNarrowingContext(profile, context);
    if (project === null || project.edcFamily === null) return null;
    return adapterFor(project.edcFamily);
  }

  return { families: () => [...definitionById.keys()], adapterFor, adapterForProfile };
}
