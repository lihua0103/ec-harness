// WP-04 角色卡逐包注册检查的纯规则：输入已解析的字典、2.0 卡与各插件的声明，返回问题列表，无副作用。
// 文件读取与接线在 scripts/role-card-registration-check.mjs；合成自测在 scripts/role-card-registration.test.mjs。
//
// 合同（只认两个声明版本）：
//  - clinicalRoleRequirements 的每个 id 必须在岗位字典里；
//  - 版本 1.0.0 只允许五个既有 ID（与既有插件清单冻结，不动既有 ID）；
//  - 版本 2.0.0 必须存在对应的 2.0 角色卡；
//  - application.json 的 knowledgePluginId 必须与知识清单 pluginId 一致（声明归属同一插件）。

/** 既有清单冻结的五个 1.0.0 角色 ID（升级 2.0 时保持不变）。 */
export const LEGACY_ROLE_IDS = ['clinical.dbd', 'clinical.dm', 'clinical.stats', 'clinical.medical', 'clinical.pm'];

/** 契约：返回问题字符串数组（空数组=通过）。入参 { dictionary, cards, plugins }；
 *  plugins 元素形如 { pluginId, applicationId, knowledgePluginId, requirements }。 */
export function checkRoleCardRegistrations({ dictionary, cards, plugins }) {
  const problems = [];
  const dictionaryIds = new Set((dictionary?.roles ?? []).map((role) => role.id));
  const cardIdsV2 = new Set((cards ?? []).filter((card) => card.version === '2.0.0').map((card) => card.id));
  for (const plugin of plugins ?? []) {
    if (plugin.knowledgePluginId !== plugin.pluginId) {
      problems.push(`${plugin.pluginId}: application.json 的 knowledgePluginId=${plugin.knowledgePluginId} 与知识清单 pluginId 不一致`);
    }
    for (const requirement of plugin.requirements ?? []) {
      if (!dictionaryIds.has(requirement.id)) {
        problems.push(`${plugin.pluginId}: 角色 ${requirement.id} 不在岗位字典`);
        continue;
      }
      if (requirement.version === '1.0.0') {
        if (!LEGACY_ROLE_IDS.includes(requirement.id)) {
          problems.push(`${plugin.pluginId}: 1.0.0 声明只允许既有五 ID，发现 ${requirement.id}`);
        }
      } else if (requirement.version === '2.0.0') {
        if (!cardIdsV2.has(requirement.id)) {
          problems.push(`${plugin.pluginId}: 2.0.0 声明缺对应的 2.0 角色卡 ${requirement.id}`);
        }
      } else {
        problems.push(`${plugin.pluginId}: 未知的声明版本 ${requirement.id}@${requirement.version}（只认 1.0.0 与 2.0.0）`);
      }
    }
  }
  return problems;
}
