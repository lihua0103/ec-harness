/** 角色卡知识镜头按族选择（TRN-04）：族不适用时把 topics/pageSets 收窄为空；
 *  未声明族、显式 any 或含目标族时保留原镜头。族名先经适配器注册表归一，未知族抛 EDC_FAMILY_UNKNOWN。 */
import { createHash } from 'node:crypto';
import { EDC_WILDCARD } from '../applicability/edc-families.js';
import { createEdcAdapterRegistry } from '../applicability/edc-adapter.js';
import type { RoleCardKnowledgeLens } from './card-v2.js';
import { ROLE_CARDS_V2 } from './role-cards.v2.js';

/** 本函数只消费镜头，任何带 knowledgeLens 的 2.0 角色卡都满足。 */
export interface RoleCard {
  readonly knowledgeLens: RoleCardKnowledgeLens;
}

/** 与注册表/收窄同一比较键：NFKC + 去首尾空白 + 小写；卡片声明值不保证规范，按同口径比对。 */
function lensKey(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

/** 按族选镜头：目标族在卡片的 edcFamilies 内（或声明为空/含 any）时原样返回，否则收窄为空镜头。 */
export function knowledgeLensForFamily(
  card: RoleCard,
  familyId: string,
  registry = createEdcAdapterRegistry(),
): RoleCardKnowledgeLens {
  const family = lensKey(registry.adapterFor(familyId).familyId);
  const declared = card.knowledgeLens.edcFamilies.map(lensKey);
  if (declared.length === 0 || declared.includes(EDC_WILDCARD) || declared.includes(family)) {
    return card.knowledgeLens;
  }
  return { ...card.knowledgeLens, topics: [], pageSets: [] };
}

/** 岗位镜头的 Run 绑定（ROL-05）：同一 Work 下每个岗位是一条独立 Run，镜头固定在记录体里，
 *  不新增检索维度。镜头只取卡片声明值；绑定摘要用于从 Run 记录复算/核对。 */
export interface RoleLensRunBinding {
  readonly roleId: string;
  readonly workId: string;
  readonly scenarioId: string;
  readonly lens: RoleCardKnowledgeLens;
  /** 对 { roleId, workId, scenarioId, lens } 规范 JSON 的 sha256，用于复算核对。 */
  readonly bindingDigest: string;
  readonly basis: readonly string[];
}

/** 镜头规格键序固定，摘要只对声明值复算，不掺业务数据。 */
const bindingContent = (binding: Omit<RoleLensRunBinding, 'bindingDigest' | 'basis'>): string =>
  JSON.stringify({
    roleId: binding.roleId,
    workId: binding.workId,
    scenarioId: binding.scenarioId,
    lens: {
      topics: [...binding.lens.topics],
      scenarioFamilies: [...binding.lens.scenarioFamilies],
      pageSets: [...binding.lens.pageSets],
      edcFamilies: [...binding.lens.edcFamilies],
    },
  });

/** 按岗位镜头生成独立 Run 绑定：卡片不存在或入参空白时返回 undefined（不猜、不抛错）。
 *  纯函数：不读时钟、不改入参；绑定摄入 Run 记录 body 由调用方完成（不改表）。 */
export function roleLensRunBindingOf(
  roleId: string,
  workId: string,
  scenarioId: string,
): RoleLensRunBinding | undefined {
  if (!roleId.trim() || !workId.trim() || !scenarioId.trim()) return undefined;
  const card = ROLE_CARDS_V2.find((entry) => entry.id === roleId);
  if (card === undefined) return undefined;
  const lens: RoleCardKnowledgeLens = Object.freeze({
    topics: Object.freeze([...card.knowledgeLens.topics]),
    scenarioFamilies: Object.freeze([...card.knowledgeLens.scenarioFamilies]),
    pageSets: Object.freeze([...card.knowledgeLens.pageSets]),
    edcFamilies: Object.freeze([...card.knowledgeLens.edcFamilies]),
  });
  const content = { roleId, workId, scenarioId, lens };
  return Object.freeze({
    ...content,
    bindingDigest: createHash('sha256').update(bindingContent(content), 'utf8').digest('hex'),
    basis: Object.freeze(['ROLE_CARD_LENS']),
  });
}

/** 从冻结内容复核摘要，不按今天的角色卡重新生成旧 Run 的镜头。 */
export function verifyRoleLensRunBinding(binding: RoleLensRunBinding): boolean {
  try {
    return createHash('sha256').update(bindingContent(binding), 'utf8').digest('hex') === binding.bindingDigest;
  } catch {
    return false;
  }
}
