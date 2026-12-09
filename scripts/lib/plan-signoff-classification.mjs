// 签署分类规则（plan-ledger 用）：按需求文本与验收要点判定每项需求的证据等级与签署角色。
//
// 证据级别字符串与 scripts/accept-enterprise-harness.mjs 的 `['T', 'Qᴮ', 'Pᴬ']` 逐字一致：
//   E = ENGINEERING_VERIFIED（本仓库可执行的测试/脚本回执，机器取得）；
//   T / Qᴮ / Pᴬ 只能由具名主体签署取得（有效性校验由另一个脚本负责，这里只做分类）。
// 状态口径：未执行写 NOT_RUN，证据不完整写 UNKNOWN，两者都不计通过（PLT-08 / NFR-12 不伪造）。

export const LEVEL_ORDER = ['E', 'T', 'Qᴮ', 'Pᴬ'];

/** 基础等级：按需求行批次。 */
const BASE_LEVELS = {
  B0: ['E'],
  B1a: ['E'],
  B1b: ['E'],
  B1c: ['E'],
  B2: ['E', 'T'],
  B3: ['E', 'T', 'Qᴮ', 'Pᴬ'],
  B4: ['E', 'T', 'Pᴬ'],
};

/** 追加等级关键词：判定文本（需求 text + acceptance）命中任一关键词即追加该等级。 */
const EXTRA_KEYWORDS = {
  'T': ['真实 IdP', '目标环境', '真实身份', '真实环境', '真实租户', '真实员工', '真实多人', '灾备', '恢复演练', '区域失联'],
  'Qᴮ': ['受监管', '业务签署', '具名签署', 'QA 文件控制', '业务裁定', '独立业务 QC', '独立 QC', '独立评分', '盲评', '业务 QC'],
  // 「受众」单列于「受众批准」之外：PLT-12 的开放门以受众边界触发（其验收断言即第 7 章 R13 的试点/正式许可），
  // 正文只有「受众」二字而没有「受众批准」，不加则该条会漏掉 Pᴬ。
  'Pᴬ': ['试点', 'PRODUCTION', '受众批准', '受众', '组织发布', '平台负责人授权', '具名批准', '运营许可'],
};

/** 追加等级 → 签署角色；Pᴬ 的角色按判定文本细分。 */
const LEVEL_ROLES = { 'T': 'QA_LEAD', 'Qᴮ': 'BUSINESS_QC' };

const sortLevels = (levels) => LEVEL_ORDER.filter((level) => levels.includes(level));

/** 分类单个需求：返回 { class, levels, roles }。判定文本 = 需求 text + acceptance 拼接。 */
export function classifyRequirement(req) {
  const judgmentText = `${req.text}${req.acceptance ?? ''}`;
  const levels = [...(BASE_LEVELS[req.batch] ?? ['E'])];
  for (const [level, keywords] of Object.entries(EXTRA_KEYWORDS)) {
    if (!levels.includes(level) && keywords.some((keyword) => judgmentText.includes(keyword))) levels.push(level);
  }
  const sorted = sortLevels(levels);
  const roles = [];
  if (sorted.includes('T')) roles.push(LEVEL_ROLES['T']);
  if (sorted.includes('Qᴮ')) roles.push(LEVEL_ROLES['Qᴮ']);
  if (sorted.includes('Pᴬ')) {
    roles.push(judgmentText.includes('受众') ? 'AUDIENCE_APPROVER'
      : judgmentText.includes('平台负责人授权') ? 'RELEASE_OWNER' : 'PILOT_OWNER');
  }
  return {
    class: sorted.length === 1 && sorted[0] === 'E' ? 'machine' : 'signed',
    levels: sorted,
    roles,
  };
}

/** 工作包分类：其需求全为 machine 则 'machine'，否则 'signed'；levels 取并集并排序。 */
export function classifyWorkPackage(reqsOfClassified) {
  const levels = new Set();
  let allMachine = true;
  for (const req of reqsOfClassified) {
    if (req.class !== 'machine') allMachine = false;
    for (const level of req.levels) levels.add(level);
  }
  return { class: allMachine ? 'machine' : 'signed', levels: sortLevels([...levels]) };
}
