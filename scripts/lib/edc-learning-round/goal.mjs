/** 学习轮目标文本模板：写清人工 ALS/草稿/输出路径、工作目录、主笔-供稿-整合-评审步骤与红线；
 *  不接收任何凭据（本函数不接收 token）。 */
import { join } from 'node:path';
import { EDC_TOPICS } from './args.mjs';

function topicList(topics) {
  const list = Array.isArray(topics) ? topics.filter((topic) => typeof topic === 'string' && topic.trim()) : [];
  return list.length > 0 ? list : EDC_TOPICS;
}

/** 构造单个项目的 EDC 学习轮目标文本；不得包含任何凭据。 */
export function buildGoalText({
  shortName,
  roundId,
  buildRound,
  projectId,
  manualAlsPath,
  draftPath,
  originalDraftPath,
  workspaceDir,
  outputDir,
  candidatesPath,
  topics = EDC_TOPICS,
}) {
  const candidatesFile = candidatesPath ?? join(outputDir, `round-${roundId}-candidates.json`);
  const roundedOutput = roundId;
  const diffPath = join(outputDir, `round-${roundedOutput}-diff.json`);
  const attributionTemplatePath = join(outputDir, `round-${roundedOutput}-attribution.template.json`);
  const attributionPath = join(outputDir, `round-${roundedOutput}-attribution.json`);
  const t2DiffPath = join(outputDir, `round-${roundedOutput}-diff.t2.json`);
  const t2Relative = `learning/${roundedOutput}/round-${roundedOutput}-diff.t2.json`;
  const topicsText = topicList(topics).join('、');
  const lines = [
    `【项目】${shortName}（projectId=${projectId}）`,
    `【轮次】学习轮次 roundId=${roundedOutput}；生成轮次 buildRound=${buildRound}；场景 scenario='edc.distill'`,
    '【输入（绝对路径）】',
    `- 人工 ALS：${manualAlsPath}`,
    `- 本轮草稿 xml：${draftPath}${originalDraftPath && originalDraftPath !== draftPath ? `（原始草稿：${originalDraftPath}）` : ''}`,
    `【工作目录（绝对路径，所有 directory 一律填它）】${workspaceDir}`,
    `【输出目录（绝对路径）】${outputDir}`,
    `【候选清单文件（绝对路径）】${candidatesFile}`,
    `【对照差异文件（绝对路径）】${diffPath}、${attributionTemplatePath}、${attributionPath}、${t2DiffPath}`,
    '【硬性约束】禁止向人提问；只可读取工作目录内的人工 ALS、草稿、输出目录产物与本轮知识检索结果；不得改写人工件或项目原始资料；禁止读取输出目录中的 learning-round-summary.json（旧摘要，非本轮输入）。',
    '',
    '【步骤 1 主笔（clinical.dbd）：规范化 → 基准 → 对照 → 逐条归因】',
    `1) 调用 edc_build_als_normalize({ workbook: '${manualAlsPath}', outDir: '${outputDir}' }) 规范化人工 ALS 工作簿，规范化草稿写到 outDir/edc-build/ 下。`,
    `2) 调用 edc_build_benchmark({ alsBase64: <规范化后的草稿 xml base64>, baselineBase64: <人工 ALS 规范化件 xml base64>, edcFamily: 'rave' }) 比对基准。`,
    `3) 调用 edc_build_als_diff({ roundId: '${roundedOutput}', baseline: '${manualAlsPath}', generated: '${draftPath}', outDir: '${outputDir}' }) 产出差异集 manifest、逐条差异 NDJSON、归因模板与完整对照差异 Excel；runId 不用填，工具自动取本次 Run 的真实 runId。`,
    `4) 读取归因模板 ${attributionTemplatePath}，对每条差异按三分账给出类别（t1 统一规则 / t2 模式知识（唯一可进候选） / t3 项目特定 / templateDrift / pluginDefect / unclassified）与不少于 20 字的理由，再调用 edc_build_attribute_round({ roundId: '${roundedOutput}', directory: '${workspaceDir}', attribution: [{ id, class, reason }] })；runId 不用填，工具自动取本次 Run 的真实 runId；t2 大于 0 时产出 round-${roundedOutput}-diff.t2.json 与 round-${roundedOutput}-items.t2.ndjson。`,
    '',
    '【步骤 2 供稿（clinical.dm / clinical.stats / clinical.medical，各角色独立视角）】',
    `1) 读 T2 子差异集 ${t2DiffPath} 中本角色视角的 t2 条目。`,
    '2) 把「为什么人工这样设计、什么条件下应这样设计、怎样验证」写成可迁移的决策经验（不得照抄 OID、字段名与原文）。',
    `3) 逐条调用 edc_build_knowledge_capture：directory 填 '${workspaceDir}'，diffManifestPath 指向 T2 子差异集（相对 directory 填 '${t2Relative}'，绝对路径 ${t2DiffPath}），不传 sourceCaseId、不传 roleId，工具会按本次 Run 绑定的岗位自动新开个案并沉淀，scenario 填 'edc.distill'，topics 从 edc-build 的 topic 集合里选（${topicsText}）；返回 ok 且 status 为 DELIVERED 才算沉淀成功；必填 projectId='${projectId}'、schemaVersion=1、idempotencyKey、applicability[]、method、validationStrategy、limitations[]、syntheticCases[{input,expected}]、version、title、topics[]。`,
    '',
    '【步骤 3 整合（主笔）：候选清单】',
    `把本轮回执汇总写成 ${candidatesFile}（数组，每项 knowledgeId、revision、title、roleId、method 摘要）。`,
    '',
    '【步骤 4 独立评审（clinical.qc）：逐条判断】',
    `对候选清单 ${candidatesFile} 逐条判断。【强制交付格式】最终回复正文末尾必须包含一个 JSON 代码块（以三个反引号加 json 标记开头，换行后为合法 JSON，再以三个反引号结束，形如）：\n\`\`\`json\n{"protocol":"clinical-role-judgment/1","roles":[{"id":"clinical.qc","version":"<版本号>","verdict":"endorse","claims":[{"claim":"[ENDORSE] <knowledgeId>@<revision> <不超过 200 字的理由>","evidence":["<候选清单文件或 knowledgeId@revision>"],"conflicts":[],"openQuestions":[],"suggestedActions":[]}]}]}\n\`\`\`\nrole.id 只写裸 id "clinical.qc"（不得带版本后缀），verdict 只能是 endorse/concern/object 之一，每个 claim 只能含 claim/evidence/conflicts/openQuestions/suggestedActions 五个键（缺一不可，无内容写空数组）；平台只从最终回复提取该 JSON 代码块，把结论写进 review-verdict.json 或其他文件不能替代最终回复里的 JSON 代码块。为每个候选在 claims 里输出一条 claim，claim 文本以「[ENDORSE] <knowledgeId>@<revision> 」或「[CONCERN] <knowledgeId>@<revision> 」或「[OBJECT] <knowledgeId>@<revision> 」开头，后接不超过 200 字的理由（需要激活的候选必须用 [ENDORSE]，且 knowledgeId@revision 与候选清单逐字一致）。`,
    '',
    '【禁止】禁止向人提问；禁止读取工作目录之外的任何文件；禁止把未验证结果说成完成。',
  ];
  return lines.join('\n');
}
