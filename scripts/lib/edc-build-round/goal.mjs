/** 生成轮目标文本模板：把输入目录、红线、流程、交付与业务口径写成确定性文本；
 *  不接收任何凭据，也不提供人工 ALS 路径。 */
import { join } from 'node:path';

/** 构造单个项目的 EDC 构建目标文本；不得包含任何凭据（本函数不接收 token）。 */
export function buildGoalText({ shortName, roundId, projectId, workspaceEdc }) {
  const protocolDir = join(workspaceEdc, '1-Protocal');
  const crfDir = join(workspaceEdc, '3-CRF');
  const outDir = join(workspaceEdc, '4-EDC-BUILD');
  const draftDir = join(outDir, 'edc-build');
  const lines = [
    `【项目】${shortName}（projectId=${projectId}；roundId=${roundId}）`,
    '【输入目录（绝对路径）】',
    `- 方案目录：${protocolDir}`,
    `- CRF / aCRF 目录：${crfDir}`,
    '【生成前红线】生成之前不得读取任何人工交付的 ALS 或库设计文件；本项目的人工 ALS 不在本工作区内，也不要去工作区之外找。',
    '【流程】',
    '1) 读取方案目录与 CRF / aCRF 目录下的文档，整理访视、表单、字段及其适用性。',
    '2) 按命名规范（CDISC / SDTM 变量命名与公司 Rave ALS 规范）为访视、表单、字段、码表确定 OID。',
    '3) 编写设计 JSON（project、edcFamily、folders、forms、fields、dictionaries），调用 edc_build_from_design，'
      + `outDir 给 '${outDir}'，草稿写到 '${draftDir}/${roundId}-<draftName>.xml'（文件名必须带本轮 roundId）。`,
    '4) 若输入目录中存在 CRF Matrix 工作簿（xlsx），才调用 edc_build_reconcile 对账并报告结果；没有 CRF Matrix 则跳过并说明。',
    '【交付】',
    `- 草稿 xml 路径（${draftDir}/${roundId}-<draftName>.xml）、specSummary、warnings；草稿待人工审核。`,
    '【业务口径与约束】',
    '- 遵循 edc-build skill 里的临床业务标准与公司 Rave ALS 规范。',
    "- 只实现了 Rave 适配器：edcFamily 一律填 'rave'。",
    '- 禁止向人提问；禁止读取输入目录之外的任何文件；不得读取或寻找任何人工 ALS、人工库设计或评分材料。',
    '- 不读受试者级数据；不改项目原始资料；不把未验证结果说成完成。',
  ];
  return lines.join('\n');
}
