/** EDC 族注册表与别名归一（KNW-02）：别名经 NFKC + 小写归一，`any` 为保留通配符，未知明确字符串拒写。 */

export interface EdcFamilyNames {
  zh: string;
  en: string;
}

export interface EdcFamilyDefinition {
  id: string;
  names: EdcFamilyNames;
  aliases: readonly string[];
}

export interface EdcRegistryError extends Error {
  code: string;
}

/** 通配符字面量：只有声明里明确写 `any` 才取得通配资格（架构 §5.2）。 */
export const EDC_WILDCARD = 'any';

// KNW-02 初始注册表：只收录有出处的族，出处见各行注释。
// 汇总出处：docs/clinical-doc/附件/依据文档/DSH-AGENT-PLATFORM-CORE-ARCHITECTURE-20261208.md:69
//（「EDC 多族并存（研究文档涉及 Rave、太美、Zelta、TrialMaster、OpenClinica、Clinflash，见 DVP-GENERATION-RESEARCH.md）」）；
// docs/DVP-GENERATION-RESEARCH.md:199（「EDC 为 Medidata Rave®、Zelta™ 等行业领先系统」）、
// :200（「熟练系统为 Rave、太美、CIMS、Clinflash、TrialMaster、百奥知、商略达、OpenClinica」）、
// :207（「Rave 优先……Zelta 次之，太美等国内系统第二批」）；
// Rave 另见 plugins/dm-dvp/src/render.ts:8（'rave-steps'）与 plugins/dm-dvp/src/parse.ts:116（'Edit Checks Rave'）。
export const EDC_FAMILIES_V1: readonly EdcFamilyDefinition[] = [
  { id: 'rave', names: { zh: 'Rave', en: 'Medidata Rave' }, aliases: ['rave', 'medidata rave'] },
  // id 'taimei' / 'baiaozhi' / 'shanglvda' 分别为「太美」「百奥知」「商略达」的拉丁转写（文档只给中文名）。
  { id: 'taimei', names: { zh: '太美', en: 'Taimei' }, aliases: ['taimei', '太美'] },
  { id: 'zelta', names: { zh: 'Zelta', en: 'Zelta' }, aliases: ['zelta'] },
  { id: 'cims', names: { zh: 'CIMS', en: 'CIMS' }, aliases: ['cims'] },
  { id: 'clinflash', names: { zh: 'Clinflash', en: 'Clinflash' }, aliases: ['clinflash'] },
  { id: 'trialmaster', names: { zh: 'TrialMaster', en: 'TrialMaster' }, aliases: ['trialmaster'] },
  { id: 'baiaozhi', names: { zh: '百奥知', en: 'Baiaozhi' }, aliases: ['baiaozhi', '百奥知'] },
  { id: 'shanglvda', names: { zh: '商略达', en: 'Shanglvda' }, aliases: ['shanglvda', '商略达'] },
  { id: 'openclinica', names: { zh: 'OpenClinica', en: 'OpenClinica' }, aliases: ['openclinica'] },
];

function edcFamilyError(code: string, message: string): EdcRegistryError {
  return Object.assign(new Error(message), { code });
}

/** 归一键：NFKC + 去首尾空白 + 小写，id 与别名共用同一比较基准。 */
function registryKey(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

export interface EdcFamilyRegistry {
  /** 登记一个族：id 或别名与既有族冲突（含通配符保留字、空值）时抛 EDC_FAMILY_ALIAS_CONFLICT。 */
  register(entry: { id: string; aliases: readonly string[] }): void;
  /** 别名或 id 归一到规范族 id；`any` 原样保留为通配；不认识的值抛 EDC_FAMILY_UNKNOWN。 */
  normalize(value: string): string;
  /** 判断给定 id（归一后）是否为 `any` 通配。 */
  isWildcard(value: string): boolean;
}

/** 从初始定义创建注册表；initial 内部冲突同样抛 EDC_FAMILY_ALIAS_CONFLICT，未知值只在 normalize 时拒。 */
export function createEdcFamilyRegistry(initial: readonly EdcFamilyDefinition[] = []): EdcFamilyRegistry {
  const idByKey = new Map<string, string>();

  function register(entry: { id: string; aliases: readonly string[] }): void {
    const idKey = registryKey(entry.id);
    if (idKey === '' || idKey === EDC_WILDCARD || idByKey.has(idKey)) {
      throw edcFamilyError('EDC_FAMILY_ALIAS_CONFLICT', `EDC 族 id 冲突或非法: ${entry.id}`);
    }
    const keys = [idKey];
    for (const alias of entry.aliases) {
      const aliasKey = registryKey(alias);
      // 别名与自身 id 重复是冗余而非冲突；与其他族或族内其他别名重复才是冲突。
      if (aliasKey === idKey) continue;
      if (aliasKey === '' || aliasKey === EDC_WILDCARD || idByKey.has(aliasKey) || keys.includes(aliasKey)) {
        throw edcFamilyError('EDC_FAMILY_ALIAS_CONFLICT', `EDC 族别名冲突: ${alias}（族 ${entry.id}）`);
      }
      keys.push(aliasKey);
    }
    for (const key of keys) idByKey.set(key, idKey);
  }

  function normalize(value: string): string {
    const key = registryKey(value);
    if (key === EDC_WILDCARD) return EDC_WILDCARD;
    const id = idByKey.get(key);
    if (id === undefined) throw edcFamilyError('EDC_FAMILY_UNKNOWN', `未知的 EDC 族: ${value}`);
    return id;
  }

  function isWildcard(value: string): boolean {
    return registryKey(value) === EDC_WILDCARD;
  }

  for (const definition of initial) register(definition);
  return { register, normalize, isWildcard };
}
