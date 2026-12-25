/** 目标文本模板：把学习轮的四类步骤、全部绝对路径与约束写成确定性文本，便于测试与审计。 */
import { dirname, join, relative } from 'node:path';

function topicHint(topics) {
  const list = Array.isArray(topics) ? topics.filter((topic) => typeof topic === 'string' && topic.trim()) : [];
  return list.length > 0 ? `（dm-dvp 已有 topic：${list.join('、')}）` : '';
}

/** 构造单个项目的学习轮目标文本；不得包含任何凭据（本函数不接收 token）。 */
export function buildGoalText({
  shortName,
  roundId,
  projectId,
  baselinePath,
  generatedPath,
  outputDir,
  candidatesPath,
  workspaceDir,
  topics = [],
}) {
  const candidatesFile = candidatesPath ?? join(outputDir, `round-${roundId}-candidates.json`);
  const attributionPath = join(outputDir, `round-${roundId}-attribution.json`);
  const attributionTemplatePath = join(outputDir, `round-${roundId}-attribution.template.json`);
  const diffPath = join(outputDir, `round-${roundId}-diff.json`);
  const t2DiffPath = join(outputDir, `round-${roundId}-diff.t2.json`);
  // worker 工作目录与产物登记根：<项目目录>/workspace，由生成件路径反推（4-DVP/<file> 的上两级）。
  const workDirectory = workspaceDir ?? dirname(dirname(generatedPath));
  // diffManifestPath 相对 directory（=workDirectory）解析：与 resolveWithinDirectory 基准保持一致。
  const t2RelativePath = relative(workDirectory, t2DiffPath).replaceAll('\\', '/');
  const lines = [
    `【项目】${shortName}（projectId=${projectId}）`,
    `【轮次】roundId=${roundId}；场景 scenario='dvp.distill'`,
    '【输入（绝对路径）】',
    `- 人工 DVP 基线：${baselinePath}`,
    `- 本轮生成 DVP：${generatedPath}`,
    `【工作目录（绝对路径，同时包含差异集与生成件）】${workDirectory}`,
    `【输出目录（绝对路径）】${outputDir}`,
    `【候选清单文件（绝对路径）】${candidatesFile}`,
    `【对照差异文件（绝对路径）】${diffPath}、${attributionPath}、${t2DiffPath}`,
    '【硬性约束】禁止读取或改写人工交付件以外的项目数据；禁止向人提问；只可读取以上输入与输出目录；禁止读取输出目录中的 learning-round-summary.json（旧摘要，非本轮输入）。',
    '',
    '【步骤 1 主笔（clinical.dm-programmer）：对照与分组归因】',
    `1) 先调用 dm_dvp_compare_round({ roundId: '${roundId}', runId: '<当前 Run 的 runId>', baselinePath: '${baselinePath}', generatedPath: '${generatedPath}', outDir: '${outputDir}' }) 产出差异集 manifest 与归因模板。`,
    `2) 读取归因模板 ${attributionTemplatePath}，条目字段为 page（页）、dimension（规则类型）、side（差异方向）、text（规则文本）。`,
    `3) 按三分账（t1 统一规则 / t2 模式知识 / t3 项目特定 / templateDrift 模板漂移 / pluginDefect 插件缺陷）按（页 × 规则类型 × 差异方向）分组，必要时用 selector.textIncludes / textExcludes 细分；禁止逐条枚举 id。再调用 dm_dvp_attribute_round({ roundId: '${roundId}', runId: '<当前 Run 的 runId>', directory: '${workDirectory}', groups: [{ selector: { page, dimension, side, textIncludes, textExcludes }, class, reason }] })；t2 只给跨项目通用模式并写不少于 40 字的理由（说明为何是通用模式而非本项目特有）。`,
    `4) 工具会在 ${t2DiffPath} 与同目录的 rules.t2.ndjson 产出 T2 子差异集，不要手工改写；t2 为 0 时工具不产出该文件。调用后核对工具返回的各组样本与 unclassified 条数，必要时调整分组再次调用（最后一次调用产物生效）；最终回复只写摘要（不超过 30 行），不要在回复里复述归因明细。`,
    '',
    '【步骤 2 供稿（clinical.dm / clinical.dbd / clinical.stats / clinical.medical，各角色独立）】',
    `1) 沉淀不设条数上限：按 T2 每种跨项目通用模式各自沉淀独立可迁移经验，尽量覆盖全部差异页与规则类型，不凑数；T2 为 0 或文件不存在时仍不沉淀。先确认 T2 子差异集 ${t2DiffPath} 是否存在：若 T2 为 0 或该文件不存在，本角色不沉淀、给出简短说明后完成。`,
    '2) 读 T2 时先看分组统计与样本（attribution 工具返回的 totals 与 groups）；需要看条目时用 grep 或限制行数读取（每次不超过 60 行），禁止整文件读入。',
    '3) 把「为什么人工这样做、什么条件下应这样做、怎样验证」写成可迁移的决策经验；用自己的话写，不得复制规则原文的连续 40 字片段，不要写带点的大写项目标识（SDTM 的「域.变量」写法可以），不得照抄字段名、标识与原文。',
    `4) 每条候选调用一次 dm_dvp_knowledge_capture：不传 sourceCaseId、不传 roleId，工具会按本次 Run 绑定的岗位自动新开个案并沉淀；directory 填 '${workDirectory}'（必须同时包含差异集 manifest 与生成件），diffManifestPath 传相对 directory 的路径 '${t2RelativePath}'，scenario 填 'dvp.distill'，topics 从 dm-dvp 已有 topic 集合里选${topicHint(topics)}；必填 projectId、diffManifestPath、schemaVersion=1、idempotencyKey、applicability[]、method、validationStrategy、limitations[]、syntheticCases[{input,expected}]、version、title、topics[]。applicability 写明适用维度（EDC 系统族/研究类型/分期；三项都不限定就写通用），不要写项目名/项目代号/字段名，平台会按项目档案自动写入维度标签。返回 ok 且 status 为 DELIVERED 才算沉淀成功；被校验拒绝的条目按返回的问题改写后最多重试 1 次，仍被拒就放弃。`,
    '5) 最终回复里每条沉淀成功的候选带上工具返回的 knowledgeId、revision、caseId 作为证据，不得凭空声称已沉淀。',
    '',
    '【步骤 3 整合（主笔）：候选清单】',
    `把本轮回执汇总写成 ${candidatesFile}（数组，每项 5 个字段：knowledgeId、revision、title、roleId、method 摘要；T2 为 0 或各角色均未沉淀时写空数组 []）。`,
    '',
    '【步骤 4 独立评审（clinical.qc）：逐条判断】',
    `对候选清单 ${candidatesFile} 逐条判断。【强制交付格式】最终回复正文末尾必须包含一个 JSON 代码块（以三个反引号加 json 标记开头，换行后为合法 JSON，再以三个反引号结束，形如）：\n\`\`\`json\n{"protocol":"clinical-role-judgment/1","roles":[{"id":"clinical.qc","version":"<版本号>","verdict":"endorse","claims":[{"claim":"[ENDORSE] <knowledgeId>@<revision> <不超过 200 字的理由>","evidence":["<候选清单文件或 knowledgeId@revision>"],"conflicts":[],"openQuestions":[],"suggestedActions":[]}]}]}\n\`\`\`\nrole.id 只写裸 id "clinical.qc"（不得带版本后缀），verdict 只能是 endorse/concern/object 之一，每个 claim 只能含 claim/evidence/conflicts/openQuestions/suggestedActions 五个键（缺一不可，无内容写空数组）；平台只从最终回复提取该 JSON 代码块，把结论写进 review-verdict.json 或其他文件不能替代最终回复里的 JSON 代码块。为每个候选在 claims 里输出一条 claim，claim 文本以「[ENDORSE] <knowledgeId>@<revision> 」或「[CONCERN] <knowledgeId>@<revision> 」或「[OBJECT] <knowledgeId>@<revision> 」开头，后接不超过 200 字的理由（需要激活的候选必须用 [ENDORSE]，且 knowledgeId@revision 与候选清单逐字一致）；T2 为 0 或候选为空时输出一条说明性判断（不带 claim 前缀），仍放在上述 \`\`\`json 代码块中。`,
  ];
  return lines.join('\n');
}
