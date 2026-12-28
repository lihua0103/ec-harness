/** 生成轮目标文本模板：只写输入、硬约束、检索约束、流程、产物与业务口径；
 *  不接收任何凭据，也不接收人工件文件名（人工件只在评分侧使用）。
 *  目标文本本体是部署数据（goal-template.txt，等宽占位符 {{name}}），不在代码里写死业务文案；
 *  部署可用 --goal-template/环境变量 DVP_GENERATION_GOAL_TEMPLATE 替换为本项目任务书。 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const TEMPLATE_URL = new URL('./goal-template.txt', import.meta.url);

/** 占位符渲染：{{name}} → vars[name]；模板出现未知占位符即报错（fail-closed，不生成本成品目标文本）。 */
export function renderGoalTemplate(template, vars) {
  return template.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (_all, name) => {
    if (!Object.prototype.hasOwnProperty.call(vars, name)) {
      throw new Error(`GOAL_TEMPLATE_PLACEHOLDER_UNKNOWN: ${name}`);
    }
    return String(vars[name]);
  });
}

/** 读取目标模板：显式 templatePath 优先，其次环境变量 DVP_GENERATION_GOAL_TEMPLATE，缺省用同目录内置数据文件。 */
export function loadGoalTemplate(templatePath) {
  const pick = (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
  const explicit = pick(templatePath) ?? pick(process.env.DVP_GENERATION_GOAL_TEMPLATE);
  const text = explicit === undefined ? readFileSync(TEMPLATE_URL, 'utf8') : readFileSync(explicit, 'utf8');
  return text.replace(/^\uFEFF/, '');
}

export function buildGoalText(
  {
    shortName,
    roundId,
    projectId,
    workspaceDir,
    protocolDir,
    alsDir,
    crfDir,
    baselineDir,
    generatedPath,
  },
  options = {},
) {
  const workSubDir = join(workspaceDir, '_work');
  return renderGoalTemplate(loadGoalTemplate(options.templatePath), {
    shortName,
    roundId,
    projectId,
    workspaceDir,
    protocolDir,
    alsDir,
    crfDir,
    baselineDir,
    generatedPath,
    workSubDir,
    leadDraftPath: join(workSubDir, 'lead-draft.xlsx'),
    leadCoverageManifest: join(workSubDir, 'lead-coverage-manifest.json'),
  });
}
