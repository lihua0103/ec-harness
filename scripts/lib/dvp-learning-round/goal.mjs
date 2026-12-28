/** 学习轮目标文本模板：把学习轮的四类步骤、全部绝对路径与约束写成确定性文本，便于测试与审计。
 *  目标文本本体是部署数据（goal-template.txt，等宽占位符 {{name}}），不在代码里写死业务文案；
 *  部署可用环境变量 DVP_LEARNING_GOAL_TEMPLATE 替换为本项目任务书。 */
import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

const TEMPLATE_URL = new URL('./goal-template.txt', import.meta.url);

function topicHint(topics) {
  const list = Array.isArray(topics) ? topics.filter((topic) => typeof topic === 'string' && topic.trim()) : [];
  return list.length > 0 ? `（dm-dvp 已有 topic：${list.join('、')}）` : '';
}

/** 占位符渲染：{{name}} → vars[name]；模板出现未知占位符即报错（fail-closed）。 */
export function renderGoalTemplate(template, vars) {
  return template.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (_all, name) => {
    if (!Object.prototype.hasOwnProperty.call(vars, name)) {
      throw new Error(`GOAL_TEMPLATE_PLACEHOLDER_UNKNOWN: ${name}`);
    }
    return String(vars[name]);
  });
}

/** 读取目标模板：显式 templatePath 优先，其次环境变量 DVP_LEARNING_GOAL_TEMPLATE，缺省用同目录内置数据文件。 */
export function loadGoalTemplate(templatePath) {
  const pick = (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
  const explicit = pick(templatePath) ?? pick(process.env.DVP_LEARNING_GOAL_TEMPLATE);
  const text = explicit === undefined ? readFileSync(TEMPLATE_URL, 'utf8') : readFileSync(explicit, 'utf8');
  return text.replace(/^\uFEFF/, '');
}

/** 构造单个项目的学习轮目标文本；不得包含任何凭据（本函数不接收 token）。 */
export function buildGoalText(
  {
    shortName,
    roundId,
    projectId,
    baselinePath,
    generatedPath,
    outputDir,
    candidatesPath,
    workspaceDir,
    topics = [],
  },
  options = {},
) {
  const candidatesFile = candidatesPath ?? join(outputDir, `round-${roundId}-candidates.json`);
  const attributionPath = join(outputDir, `round-${roundId}-attribution.json`);
  const attributionTemplatePath = join(outputDir, `round-${roundId}-attribution.template.json`);
  const diffPath = join(outputDir, `round-${roundId}-diff.json`);
  const t2DiffPath = join(outputDir, `round-${roundId}-diff.t2.json`);
  // worker 工作目录与产物登记根：<项目目录>/workspace，由生成件路径反推（4-DVP/<file> 的上两级）。
  const workDirectory = workspaceDir ?? dirname(dirname(generatedPath));
  // diffManifestPath 相对 directory（=workDirectory）解析：与 resolveWithinDirectory 基准保持一致。
  const t2RelativePath = relative(workDirectory, t2DiffPath).replaceAll('\\', '/');
  return renderGoalTemplate(loadGoalTemplate(options.templatePath), {
    shortName,
    roundId,
    projectId,
    baselinePath,
    generatedPath,
    workDirectory,
    outputDir,
    candidatesFile,
    diffPath,
    attributionPath,
    t2DiffPath,
    attributionTemplatePath,
    t2RelativePath,
    topicHint: topicHint(topics),
  });
}
