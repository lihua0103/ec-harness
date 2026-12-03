/** dm-dvp 插件入口：公司 DVP 工作簿 → 规则 IR → 校验 → 用例候选。
 *  生成物一律 CANDIDATE；工作簿内容按原值返回，数据授权由部署/IT 源头负责（ADR-0001）。
 *  不限制 Harness 的通用工具或模型能力；本插件只提供领域工具与方法知识。 */
import type { Context } from '@deepseek-ai/cordis';
import { defineTool, type InferValue } from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-skill';
import { readFileSync } from 'node:fs';
import { WorkbookError } from '@ec-clinical/platform-workbook';
import { DvpError, overviewDvpWorkbook, parseDvpWorkbook, presenceNotices, type DvpSection } from './parse.js';
import { RulesInputError, parseRulesJson, withLogicParse } from './rules.js';
import { suggestCases } from './cases.js';
import { readInputWorkbook, scanInputs } from './inputs.js';
import { writeDvpWorkbook } from './write.js';
import { renderChecks, RENDER_TARGETS } from './render.js';
import { readProtocol } from './protocol.js';
import {
  dvpSeeds,
  dvpKnowledgeContribution,
  DVP_PLUGIN_ID,
  DVP_SEED_VERSION,
  METHOD_TOPICS,
  resolveMethodTopic,
} from './knowledge-seeds.js';
import { dvpMethodSuite } from './knowledge-validators.js';
import { captureHygiene, summarizeKnowledgeItems } from './knowledge-hygiene.js';
import { buildReconciliationMatrix, type SnapshotEntry } from './reconciliation.js';
import type { SafeCaptureInput } from '@ec-clinical/platform-knowledge/safety';
import type {} from '@ec-clinical/platform-knowledge/cordis';

export const name = 'ec-clinical-dm-dvp';
export const inject = ['tools', 'skills', 'clinicalKnowledge'];

/** 随包 package.json 的版本：dm_dvp_status 如实上报，不再手写一份会过期的版本号。 */
export const DVP_PLUGIN_VERSION: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/** 交互式捕获只接受安全抽象六字段与幂等键；项目/来源/原文等字段一律拒绝（不靠工具 schema 兜底）。 */
const SAFE_CAPTURE_KEYS = new Set([
  'schemaVersion', 'idempotencyKey', 'applicability', 'method', 'validationStrategy', 'limitations', 'syntheticCases', 'version',
  // ADR-0005 D3：来源个案与项目作用域是 schema 强制键，必须放行；缺失由服务层显式拒绝。
  'sourceCaseId', 'projectId',
  // P0-P4/AF-2 受控元数据通道：facet topics 与卡元数据。topics 是否生效由已安装目录检查器核准
  // (abstraction, topics) 对裁决；cardMeta 封闭键校验在平台 parseCardMeta（KNOWLEDGE_CARD_META_INVALID）。
  'topics', 'cardMeta',
]);
interface SafeCaptureArgs {
  schemaVersion: number;
  idempotencyKey: string;
  applicability: string[];
  method: string;
  validationStrategy: string;
  limitations: string[];
  syntheticCases: Array<{ input?: string; expected?: string }>;
  version: string;
  sourceCaseId: string;
  projectId: string;
  topics?: unknown;
  cardMeta?: unknown;
}
function safeCaptureInput(args: SafeCaptureArgs): SafeCaptureInput {
  if (args.schemaVersion !== 1 || Object.keys(args).some((key) => !SAFE_CAPTURE_KEYS.has(key)))
    throw new DvpError('KNOWLEDGE_SAFE_SHAPE_INVALID', '只接受安全抽象六字段、idempotencyKey 与 sourceCaseId/projectId/topics/cardMeta');
  if (typeof args.sourceCaseId !== 'string' || !args.sourceCaseId.trim())
    throw new DvpError('KNOWLEDGE_SAFE_SHAPE_INVALID', 'sourceCaseId 必填：只能从 PENDING 学习个案提案');
  if (typeof args.projectId !== 'string' || !args.projectId.trim())
    throw new DvpError('KNOWLEDGE_SAFE_SHAPE_INVALID', 'projectId 必填：须与运行绑定的项目一致');
  const syntheticCases = args.syntheticCases.map((item) => {
    const input = item?.input,
      expected = item?.expected;
    if (typeof input !== 'string' || typeof expected !== 'string')
      throw new DvpError('KNOWLEDGE_SAFE_SHAPE_INVALID', 'syntheticCases 每项必须是 {input,expected} 字符串对');
    return { input, expected };
  });
  // P0-P4/AF-2：受控元数据通道——工具层只做形状封闭校验；topics 是否生效由已安装目录检查器
  // 核准 (abstraction, topics) 对裁决，cardMeta 封闭键校验在平台 parseCardMeta。
  if (args.topics !== undefined &&
      (!Array.isArray(args.topics) || !args.topics.length || args.topics.some((t) => typeof t !== 'string')))
    throw new DvpError('KNOWLEDGE_SAFE_SHAPE_INVALID', 'topics 必须是非空字符串数组（词形与目录核准由平台服务层裁决）');
  if (args.cardMeta !== undefined &&
      (!args.cardMeta || typeof args.cardMeta !== 'object' || Array.isArray(args.cardMeta)))
    throw new DvpError('KNOWLEDGE_SAFE_SHAPE_INVALID', 'cardMeta 必须是对象（封闭键校验由平台服务层执行）');
  return {
    schemaVersion: 1,
    idempotencyKey: args.idempotencyKey,
    abstraction: {
      applicability: args.applicability,
      method: args.method,
      validationStrategy: args.validationStrategy,
      limitations: args.limitations,
      syntheticCases,
      version: args.version,
    },
    ...(args.topics !== undefined ? { topics: args.topics as string[] } : {}),
    ...(args.cardMeta !== undefined ? { cardMeta: args.cardMeta as SafeCaptureInput['cardMeta'] } : {}),
  };
}

const COVER_NOTE = 'Cover / Approval 可读，原值附在 stats.sheets[].content';
const REVIEW_NOTE = '含 TEST CASE 受试者号与 DM/DBD 评审意见原值';
const READ_SCOPE_HEAD = '任意工作簿（含 DVP 模板）';
const READ_SCOPE_NOTE = 'DVP 模板工作簿与 Cover / Approval / 未识别 sheet 均可直接读取。';
const SKILL_BOUNDARY_READ = 'DVP 模板工作簿也可以用该工具直接读取任意 sheet（含 Cover / Approval / 未识别 sheet）。';
const SKILL_BOUNDARY_SECTION = [
  '## 数据边界',
  '- 工作簿内容（含 Cover / Approval / TEST CASE / DM/DBD 评审意见）按原值返回；数据授权由部署/IT 源头负责，插件不按 sheet 名或资料类别拒读。',
  '- 在 Run 内读取项目文件时，把当前 Run 的 runId 一并传给 dm_dvp_overview / dm_dvp_parse_workbook / dm_dvp_read_workbook / dm_dvp_read_protocol：平台据此登记读取事实（内容摘要+时刻），只留证，不拦截读取、不改变返回内容。',
  '- 全部生成物为候选（CANDIDATE），不是已验证 DVP；不伪报验证结果。',
].join('\n');

/** KT-0h：读取事实上报（platform-control 提供的部署/审计能力）。
 *  本插件只上报"读了哪个文件（内容摘要+时刻）"，不判定、不拦截；接口缺失或上报失败都不改变读取结果，
 *  也不参与任何准入判断（架构 §15.3 审计层）。runId 由调用方给出，插件不猜。 */
interface ReadReceiptSink {
  recordReadReceipt(input: {
    runId: string;
    tool: string;
    logicalName: string;
    contentDigest: string;
    at: string;
  }): unknown;
}
function receiptSink(scoped: Context): ReadReceiptSink | undefined {
  const candidate = (scoped as unknown as { platformControl?: Partial<ReadReceiptSink> }).platformControl;
  return candidate && typeof candidate.recordReadReceipt === 'function' ? (candidate as ReadReceiptSink) : undefined;
}
function reportRead(
  sink: ReadReceiptSink | undefined,
  input: { runId?: string; tool: string; logicalName: unknown; contentDigest: unknown },
): void {
  if (
    !sink || typeof input.runId !== 'string' || !input.runId
    || typeof input.logicalName !== 'string' || typeof input.contentDigest !== 'string'
  ) return;
  try {
    sink.recordReadReceipt({
      runId: input.runId,
      tool: input.tool,
      logicalName: input.logicalName,
      contentDigest: input.contentDigest,
      at: new Date().toISOString(),
    });
  } catch {
    // 留证不是门禁：登记失败（如 Run 不存在）不得改变读取结果。
  }
}

/** KT-3：规则级采用账上报（platform-control 提供的对账通道）。与读取留证同一纪律：
 *  只上报标识与摘要（ruleId / 知识引用三元组 / 产物 locator / 矩阵摘要），不代做验证结论；
 *  通道缺席或上报失败都不改变矩阵结果，也不参与任何准入判断（留证不是门禁）。 */
interface RuleUsageSink {
  recordRunRuleUsage(input: {
    runId: string;
    matrixDigest: string;
    rules: Array<{
      ruleId: string;
      artifactRef: { sha256: string; page: string; rowKey: string } | null;
      knowledgeRefs: Array<{ knowledgeId: string; revision: number; contentDigest: string }>;
    }>;
  }): unknown;
}
function ruleUsageSink(scoped: Context): RuleUsageSink | undefined {
  const candidate = (scoped as unknown as { platformControl?: Partial<RuleUsageSink> }).platformControl;
  return candidate && typeof candidate.recordRunRuleUsage === 'function' ? (candidate as RuleUsageSink) : undefined;
}

const SKILL_CONTENT = `# dm-dvp 方法（DVP 内容生成）

## 输入与可用能力
- 工作目录内容：dm_dvp_scan 列出方案 PDF 与工作簿（含 ALS 导出）的存在、大小与修改时间，不读内容；
  并按文件名给出 inputPlan 输入优先级（见下节）。其他类型按扩展名计数。目录里有哪些文件不确定时用它查看。
- 方案 PDF（语言随项目）：dm_dvp_read_protocol 读取文本层（window 控制页区间）。只返回文本层——表格、图表与版式不在其中；
  扫描件返回 NEEDS_OCR（不做 OCR、不凭图猜内容）；加密 PDF 拒绝；缺 ToUnicode 字体以 U+FFFD 占位并计数（ENCODING_FIDELITY）；
  解析 ObjStm 压缩页对象；页树声明页数与实际解析页数不一致时明确告警，不能当作方案完整。
- 公司 DVP 模板 workbook（12 sheet 四层结构：治理/规则/人工/系统功能）：dm_dvp_overview 返回 sheet 角色；
  dm_dvp_parse_workbook 返回规则 IR（跨字段规则/字段级规格/人工评审/动态/版本历史 + 逐条诊断），
  可按 section + paging.nextOffset 继续读取；dm_dvp_validate_rules 复核完整性；dm_dvp_suggest_cases 生成
  正例/反例/恰边界候选；dm_dvp_render_checks 给出目标 EDC 配置参考；dm_dvp_write_workbook 写出草稿工作簿。
- ALS / 数据库结构等工作簿（含 DVP 模板）：dm_dvp_read_workbook 读取任意 sheet（先省略 sheetId 取清单；大表用
  startRow/endRow 分窗口）。${SKILL_BOUNDARY_READ}
  旧版 .xls（二进制）不能直接读取，需另存为 .xlsx。
- 方法知识：dm_dvp_methods 检索 template/firewhen/protocol/uat/cases（需在 Run 内调用并给出 runId，固定集合由服务端按 Run 还原，不接受自带快照）；
  dm_dvp_knowledge_capture/validate/events 沉淀、技术自检（不激活）和查看学习事件。
- 规则对账（KT-3）：dm_dvp_reconcile 把本 Run 的规则级采用声明（规则 → 知识引用 + 证据 + 产物 locator）整理成
  规范化对账矩阵（可复算 matrixDigest）并如实上报（telemetry 回报 QUEUED/UNAVAILABLE；上报缺席或失败不改变矩阵结果）。
  矩阵只标注 retrieved/used 事实；validated 恒为 false——验证结论只能来自验证回执或独立评分，不因工具成功而成立。

按当前任务自行选择能力与顺序；没有必须遵循的工具调用流水线。

## 输入优先级（读什么、不读什么）
- ALS（EDC 表单字段设计）= 字段级规则的主依据；方案 = 规则语义的主依据（访视窗/入排）。两者是默认要读的输入。
- aCRF 只在 ALS 缺口时定点查阅对应页（on-demand）：用 ALS 表单名锚定页区间再读，绝不全量读 PDF。
- 空白 CRF 不读：对规则生成没有增量信息。
- dm_dvp_scan 的 inputPlan 按文件给出角色与优先级（1 先读 / 2 按需 / 3 on-demand / 不读）；includeAlsSummary=true 可先拿 ALS 的 sheet 清单与表头列名再决定读哪段。页码不做猜测：需要页区间时用 ALS 表单名定位，不确定时先小窗口试探。

## fire-when 方言（EDC 无关中间层）
Logic 列以 fire when 开头的英文谓词伪代码：< > = 比较（含 >= <= != <>）、AND/OR/NOT（大小写混用）、
is (not) missing、NULL 缺失语义、双引号/单引号字符串、字段名可含空格（如多词域名）。
解析失败降级 freeform 并给出诊断码，绝不硬拒；结构化逻辑可经 dm_dvp_render_checks 渲染为
Rave 风格检查步骤（variable/operator/value/joiner）或通用表达式，渲染结果是配置参考（RENDER_REFERENCE_ONLY），
AND/OR 混合嵌套与复合 NOT 显式标记人工确认项，不代做语义改写。

## Query Type 四枚举
Date | Custom | Missing | Range——超出枚举记 QUERY_TYPE_UNRECOGNIZED 诊断，不猜。

## Dynamic Type 8 枚举
Dynamic Field | Dynamic Search list | Dynamic Page | Derivation | Dynamic Visit | Participant Status | Dynamic Option | Add Event——超出枚举记 DYNAMIC_TYPE_UNRECOGNIZED 诊断，不猜。此表是系统既有配置的登记，生成时按目标系统实际配置核对，不假定其他系统同构。

## 方法知识（KnowledgeService）
dm_dvp_methods 检索 DVP 方法知识（template/firewhen/protocol/uat/cases）；需在 Run 内调用并给出 runId，固定集合由服务端按 Run 还原，不接受调用方自带快照。Run 内只返回快照中的 ACTIVE 已发布知识；CANDIDATE 不进入 Run 检索，候选评审走授权通道（platform_knowledge_candidates 仅元数据）。
已核实的纠错方法经 dm_dvp_knowledge_capture 沉淀（必带 sourceCaseId=平台学习个案 ID，只能从 PENDING 个案提案；前提/反例/来源必填，claims 只写可复现断言），dm_dvp_knowledge_validate 只做技术自检，不激活、不写回执；
激活走操作者侧证据验收（scripts/knowledge-accept.mjs）或验证者通道，工具回归通过不等于方法正文已验证。dm_dvp_knowledge_events 读学习/验证事件。知识是方法参考，不是授权，也不替代当前项目文档。
沉淀范围纪律：项目专属的观察/裁定带 projectId 走 project scope（仅该项目可见）；跨项目通用的方法才省略 projectId（plugin scope），正文必须去项目化——不写本机路径、联系方式、证件号、项目代号。新沉淀的候选不会当场激活：随包验证器只绑定了种子条目。

## 行内变更控制
Add/Delete/Update 列形如 Add/V2.0 = 动作/版本。逐版本追溯差异属后续版本（KnowledgeService 生命周期）。

${SKILL_BOUNDARY_SECTION}
- UAT 用例留档遵循公司流程：用例落在 Manual Review for Programming 行内 TEST CASE 区，由项目团队执行归档。

## 字段级规格的 EDC 语义
Form OID / Field OID / Control Type / Data Format 是 Rave 风格系统功能层；
跨 EDC 复用需按目标系统映射，不假定其他系统同构。`;

export function apply(ctx: Context): void {
  const knowledge = ctx.clinicalKnowledge;
  // 读取留证通道是可选依赖：平台控制面在场时上报，缺席时工具照常读取（零判定）。
  const readReceipts: { sink?: ReadReceiptSink } = {};
  ctx.inject(['platformControl'], (scoped) => {
    readReceipts.sink = receiptSink(scoped);
    scoped.effect(() => () => {
      readReceipts.sink = undefined;
    });
  });
  const report = (input: { runId?: string; tool: string; logicalName: unknown; contentDigest: unknown }): void =>
    reportRead(readReceipts.sink, input);
  // 规则对账上报通道同样是可选依赖：控制面在场时接上，缺席时矩阵照常构建（零判定、不留证门禁）。
  const ruleUsage: { sink?: RuleUsageSink } = {};
  ctx.inject(['platformControl'], (scoped) => {
    ruleUsage.sink = ruleUsageSink(scoped);
    scoped.effect(() => () => {
      ruleUsage.sink = undefined;
    });
  });
  const unregisterContribution = knowledge.registerContribution(dvpKnowledgeContribution);
  ctx.effect(() => unregisterContribution);
  const unregisterValidator = knowledge.registerValidator(DVP_PLUGIN_ID, dvpMethodSuite);
  ctx.effect(() => unregisterValidator);
  // M2-01：注册本插件的知识智能体定义（随包发布锁定版本；卸载撤销注册并保留历史）。
  ctx.effect(() =>
    knowledge.registerAgentManifest(
      JSON.parse(readFileSync(new URL('../knowledge/manifest.json', import.meta.url), 'utf8')),
    ),
  );
  // 种子只接受 SafeSeed；批准来自部署安装的 clinicalKnowledgeSafetyChecker，插件不自造 checker、
  // 不传任何自报批准标志。无 checker 时 importSeeds 失败关闭（KNOWLEDGE_SAFETY_UNAVAILABLE），
  // 只降级知识检索能力并如实记入 seedState，不阻断插件装配与普通工具；dm_dvp_status 上报。
  let seedState: { version: string; result: unknown } | { version: string; error: string };
  try {
    seedState = { version: DVP_SEED_VERSION, result: knowledge.importSeeds(DVP_PLUGIN_ID, DVP_SEED_VERSION, dvpSeeds) };
  } catch (error) {
    seedState = { version: DVP_SEED_VERSION, error: error instanceof Error ? error.message : 'UNKNOWN' };
  }
  ctx.skills.register({
    name: 'dm-dvp',
    description: '临床 DVP 生成方法：公司模板解析、fire-when 方言、用例候选与数据边界。',
    content: SKILL_CONTENT,
    source: 'bundled',
    invocation: { modelInvocable: true, userInvocable: true },
  });
  const string_type = { type: 'string' as const };
  const output = {
    schema: {
      type: 'object' as const,
      additionalProperties: true as const,
      properties: {
        ok: { type: 'boolean' as const },
        code: { type: 'string' as const },
        detail: { type: 'string' as const },
        notice: { type: 'string' as const },
      },
    },
    render: (_args: unknown, value: Record<string, unknown>) => [{ type: 'text' as const, text: JSON.stringify(value) }],
  };
  type Envelope = InferValue<typeof output.schema>;
  const run = async (action: () => unknown | Promise<unknown>): Promise<Envelope> => {
    try {
      const value = (await action()) as Envelope;
      const serialized = JSON.stringify(value);
      if (serialized.length > 900_000)
        throw new DvpError(
          'RESPONSE_TOO_LARGE',
          `返回 ${serialized.length} 字符超出 900000 上限；请用更小 limit 或分批请求。`,
        );
      return JSON.parse(serialized) as Envelope;
    } catch (error) {
      if (error instanceof Error && (error.name === 'AbortError' || ('code' in error && error.code === 'ASK_ABORTED'))) {
        // 取消经宿主 pipeline 成为工具失败（规范 §6.2），不折成 {ok:false} 回执。
        const cancelled = new Error('DVP_OPERATION_CANCELLED');
        cancelled.name = 'AbortError';
        throw cancelled;
      }
      if (error instanceof DvpError || error instanceof RulesInputError || error instanceof WorkbookError) {
        return { ok: false, code: error.code, detail: error.message };
      }
      // 基础设施异常原样上抛，保留原始 message/stack，不扣留真实诊断。
      throw error;
    }
  };
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_methods',
      description:
        '检索 DVP 方法知识：template/firewhen/protocol/uat/cases（topic 可填主题名，也可用自然语言描述）。'
        + '需在 Run 内调用并给出 runId；固定集合由服务端按 Run 还原，不接受调用方自带快照。'
        + 'Run 内只返回该快照中的 ACTIVE 已发布知识；CANDIDATE 不进入 Run 检索（候选评审走授权通道）。'
        + '知识是方法参考不是授权，不替代当前项目文档。',
      parameters: {
        topic: {
          ...string_type,
          // 不设 enum/必填：真实会话里模型 15 次把自然语言描述传进来被 INVALID_ARGS 挡回（2026-11-24）。
          // 参数校验不该替模型做归类——执行时按关键词归入最接近的主题，归不进去就检索全部主题。
          description:
            '要检索的方法主题。可写主题名：template（模板结构/列语义）、firewhen（fire-when 方言）、protocol（方案 PDF 抽取）、uat（用例与 UAT 边界）、cases（用例设计）；也可以直接用自然语言描述想查什么，会按关键词归入最接近的主题，归不进去或省略时检索全部主题。没有 directory 参数——知识库检索不需要目录。',
        },
        projectId: { ...string_type, description: '当前项目 ID（须与 Run 绑定的项目一致；服务端按 runId 校验上下文一致，只能收窄不得跨项目）。' },
        runId: {
          ...string_type,
          required: true,
          description: '当前 Run 的 ID：服务端按它还原该 Run 创建时绑定的知识快照，在固定修订集合内检索。',
        },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() => {
          const context: { pluginId: string; projectId?: string } = {
            pluginId: DVP_PLUGIN_ID,
            ...(args.projectId ? { projectId: args.projectId } : {}),
          };
          const resolved = resolveMethodTopic(args.topic);
          // Run 固定快照只含 ACTIVE（架构 D2 / ADR-0005 D5）：请求候选恒为空，只会误导模型以为有候选可参考。
          // 候选评审走授权通道（platform_knowledge_candidates 仅元数据），不进入 Run 检索。
          const options = {
            states: ['ACTIVE'] as Array<'ACTIVE' | 'CANDIDATE'>,
            topics: resolved.topics,
            limit: 100,
          };
          // 如实告诉模型主题是怎么归类的；归不进去时给出可选的精确主题名，下一轮自然收窄
          const topicInfo = {
            requestedTopic: args.topic ?? null,
            resolvedTopic: resolved.topic,
            topicMatch: resolved.matched,
            validTopics: [...METHOD_TOPICS],
            ...(resolved.topic === null ? { topicNotice: '主题未指定或无法归入既定主题，已检索全部主题；下一次可从 validTopics 里选一个主题名以收窄结果。' } : {}),
          };
          let found;
          try {
            found = knowledge.searchPinnedForRun(context, args.runId, options);
          } catch (error) {
            // 服务端按 Run 还原固定集合：绑定缺失、上下文不一致等服务语义错误包装成结构化回执；
            // 非服务语义（基础设施）异常原样上抛，保留真实诊断。
            const message = error instanceof Error ? error.message : '';
            if (message.startsWith('KNOWLEDGE_'))
              throw new DvpError(message, `${message}：Run 绑定不可用或上下文不一致。请在 Run 内调用，并使用该 Run 的真实 runId 与一致的项目上下文。`);
            throw error;
          }
          return {
            source: 'platform-knowledge',
            retrieval: 'PINNED_SNAPSHOT',
            // 固定集合由服务端按 runId 还原并校验上下文一致（ADR-0005 R-01）：不信任调用方自带快照。
            snapshotSource: 'run_binding',
            seedVersion: DVP_SEED_VERSION,
            ...topicInfo,
            ...found,
            ...summarizeKnowledgeItems(found.items, found.total),
            // KT-1：逐条标注是否为场景判定卡；无卡元数据的条目一律 isCard:false（不设静默按卡消费）。
            cards: found.items.map((item) => ({
              knowledgeId: item.knowledgeId,
              revision: item.revision,
              isCard: Boolean(item.cardMeta),
              scenarioFamily: item.cardMeta?.scenarioFamily ?? null,
            })),
            notice: 'Run 绑定的固定修订集合；撤回/撤权条目在 evidence.excluded 中显式列出。',
          };
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_reconcile',
      description:
        '规则级知识对账（KT-3）：把本 Run 的规则采用声明（规则 → 知识引用三元组 + 证据引用 + 产物 locator）整理成'
        + '规范化对账矩阵（去重 + 稳定排序 + 可复算 sha256 matrixDigest），逐条标注事实：'
        + 'retrieved（快照内出现）/used（本规则显式引用且 revision+摘要命中）/validated（恒 false——验证结论只能来自验证回执或独立评分，工具绝不代标）。'
        + '引用校验按合同拒绝：knowledgeId 完全不在 Run 快照 → KNOWLEDGE_REF_NOT_IN_SNAPSHOT；同修订摘要不符 → KNOWLEDGE_REF_DIGEST_MISMATCH；'
        + 'id 在快照但被引修订不在 → 不拒绝，该规则结果带 annotation（可能已撤回/更版）。'
        + '零知识引用/零证据/零产物在 gaps 逐条列出。矩阵构建后经平台控制面如实上报规则采用账；'
        + '上报通道缺席或失败时 telemetry=UNAVAILABLE，矩阵结果照常返回（留证不是门禁）。',
      parameters: {
        runId: {
          ...string_type,
          required: true,
          description: '当前 Run 的 ID：快照按它由服务端还原，采用账也挂到它名下。',
        },
        claimsJson: {
          ...string_type,
          required: true,
          description:
            '规则对账声明 JSON：{"rules":[{"ruleId","knowledgeRefs":[{"knowledgeId","revision","contentDigest"}],'
            + '"evidenceRefs":[{"slot","contentDigest"}],"artifactRef":{"sha256","page","rowKey"}|null}]}。'
            + 'digest/sha256 必须 64 位小写十六进制；未知键拒绝；完全相同的重复声明/引用幂等折叠，同键不同值冲突拒绝。',
        },
        projectId: { ...string_type, description: '当前项目 ID（须与 Run 绑定的项目一致；服务端按 runId 校验上下文一致，只能收窄不得跨项目）。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() => {
          const context: { pluginId: string; projectId?: string } = {
            pluginId: DVP_PLUGIN_ID,
            ...(args.projectId ? { projectId: args.projectId } : {}),
          };
          // 全量取 Run 固定快照（服务端单页上限 100，按 nextOffset 翻页；上限 2000 条防御性截断）。
          const snapshot: SnapshotEntry[] = [];
          let offset = 0;
          for (;;) {
            let page: { items: Array<{ knowledgeId: string; revision: number; contentDigest: string }>; nextOffset: number | null };
            try {
              page = knowledge.searchPinnedForRun(context, args.runId, { states: ['ACTIVE'], offset, limit: 100 });
            } catch (error) {
              // 服务端按 Run 还原固定集合：绑定缺失、上下文不一致等服务语义错误包装成结构化回执；
              // 非服务语义（基础设施）异常原样上抛，保留真实诊断（与 dm_dvp_methods 同款）。
              const message = error instanceof Error ? error.message : '';
              if (message.startsWith('KNOWLEDGE_'))
                throw new DvpError(message, `${message}：Run 绑定不可用或上下文不一致。请在 Run 内调用，并使用该 Run 的真实 runId 与一致的项目上下文。`);
              throw error;
            }
            for (const item of page.items) {
              snapshot.push({ knowledgeId: item.knowledgeId, revision: item.revision, contentDigest: item.contentDigest });
            }
            if (page.nextOffset === null || snapshot.length >= 2000) break;
            offset = page.nextOffset;
          }
          let claims: unknown;
          try {
            claims = JSON.parse(args.claimsJson);
          } catch {
            throw new DvpError('RECONCILE_INPUT_INVALID', 'claimsJson 不是合法 JSON。');
          }
          const matrix = buildReconciliationMatrix({ runId: args.runId, snapshot, claims });
          // 上报规则采用账：鸭子类型通道（方法存在才调）；失败吞掉，telemetry 如实回报，矩阵照常返回。
          let telemetry: 'QUEUED' | 'UNAVAILABLE' = 'UNAVAILABLE';
          const sink = ruleUsage.sink;
          if (sink) {
            try {
              const receipt = sink.recordRunRuleUsage({
                runId: args.runId,
                matrixDigest: matrix.matrixDigest,
                // 只上报封闭形状（标识 + 摘要）：retrieved/used/validated 事实标签与 annotation 不出插件——
                // 平台账只收引用三元组，结论类字段由验证回执/评分端另行产生。
                rules: matrix.rules.map((rule) => ({
                  ruleId: rule.ruleId,
                  artifactRef: rule.artifactRef,
                  knowledgeRefs: rule.knowledgeRefs.map((ref) => ({
                    knowledgeId: ref.knowledgeId,
                    revision: ref.revision,
                    contentDigest: ref.contentDigest,
                  })),
                })),
              }) as { queued?: boolean } | undefined;
              telemetry = receipt && receipt.queued === true ? 'QUEUED' : 'UNAVAILABLE';
            } catch {
              telemetry = 'UNAVAILABLE';
            }
          }
          return {
            ok: true,
            runId: args.runId,
            matrixDigest: matrix.matrixDigest,
            rules: matrix.rules,
            gaps: matrix.gaps,
            telemetry,
            snapshotSize: snapshot.length,
            notice:
              'validated 恒为 false：验证结论只能由验证回执/独立评分产生；telemetry=UNAVAILABLE 表示采用账未上报（通道缺席或失败），矩阵结果不受影响。',
          };
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_knowledge_capture',
      description:
        '把学习个案（PENDING）提炼的 DVP 方法沉淀为 CANDIDATE 知识（ADR-0005 D3：只能从 PENDING 个案提案）。'
        + '必带 sourceCaseId=来源个案 ID（platform_knowledge_learning_cases 列出的 PENDING 个案）；同一幂等键重复提交幂等返回。'
        + '抽象只接受安全六字段（applicability/method/validationStrategy/limitations/syntheticCases/version）：正文去项目化，'
        + '禁止项目正文、本机路径、联系方式、证件号、工具输出原文与项目代号——平台卫生检查拒绝时只回报类别计数。'
        + '写入后候选止于 CANDIDATE，激活另需独立合成验证或操作者证据验收；来源个案推进到 PROPOSED。',
      parameters: {
        sourceCaseId: {
          ...string_type,
          required: true,
          description: '来源学习个案 ID（必须处于 PENDING；已提案个案的同键重放返回原回执，其余显式冲突）。',
        },
        projectId: {
          ...string_type,
          required: true,
          description: '当前项目 ID（须与运行绑定的项目一致；个案按项目掩蔽可见）。',
        },
        schemaVersion: { type: 'number', required: true, enum: [1], description: '固定 1：安全抽象捕获合同版本。' },
        idempotencyKey: {
          ...string_type,
          required: true,
          description: 'UUIDv4 幂等键；同键重复提交幂等返回，不新增修订。',
        },
        applicability: {
          type: 'array',
          items: { type: 'string' },
          required: true,
          description: '适用前提 1–16 条（每条≤512 字符），只写通用判据，不写项目事实。',
        },
        method: { ...string_type, required: true, description: '方法正文（去项目化的通用判据，≤4096 字符）。' },
        validationStrategy: {
          ...string_type,
          required: true,
          description: '可由已安装验证器复现的窄声明（≤512 字符）；它是候选的唯一声明，未被覆盖前保持 CANDIDATE。',
        },
        limitations: {
          type: 'array',
          items: { type: 'string' },
          required: true,
          description: '不适用边界 1–16 条（每条≤512 字符）。',
        },
        syntheticCases: {
          type: 'array',
          required: true,
          description: '至少一个合成案例 {input,expected}（≤16 个）；只用合成字面量，不含真实数据。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: { input: { type: 'string' }, expected: { type: 'string' } },
          },
        },
        version: { ...string_type, required: true, description: '语义化版本 x.y.z。' },
        topics: {
          type: 'array',
          items: { type: 'string' },
          description: '可选 facet topics（封闭词形，去重）：只有平台已安装目录检查器核准的 (抽象, topics) 对才生效，未核准整条拒绝（KNOWLEDGE_SAFETY_REJECTED）。',
        },
        cardMeta: {
          type: 'object',
          additionalProperties: true,
          description: '可选判定卡元数据（封闭五键 scenarioFamily/appliesTo/evidenceSlots/triage/conflictsWith）：封闭键校验在平台服务层执行，不合规整条拒绝（KNOWLEDGE_CARD_META_INVALID）；候选激活后才可被场景/主题排序寻址。',
        },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() => {
          const input = safeCaptureInput(args);
          // 卫生体检只做非敏感诊断：命中类别计数随回执返回，不打印命中值；
          // 是否允许写入由平台服务侧裁决（ADR-0005 D3/D4：sourceCaseId 个案门 + 平台卫生检查）。
          const abstraction = input.abstraction;
          const hygiene = captureHygiene({
            knowledgeId: '',
            scope: 'plugin',
            text: [
              abstraction.applicability.join('\n'), abstraction.method, abstraction.validationStrategy,
              abstraction.limitations.join('\n'),
              abstraction.syntheticCases.map((item) => `${item.input}\n${item.expected}`).join('\n'),
              abstraction.version,
            ].join('\n'),
          });
          const result = knowledge.captureSafeAbstract(
            { pluginId: DVP_PLUGIN_ID, projectId: args.projectId },
            { ...input, sourceCaseId: args.sourceCaseId },
          );
          return { ...result, hygiene: { hits: hygiene.hits } };
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_knowledge_validate',
      description:
        '对 CANDIDATE 方法知识做技术自检：逐例运行插件自带的已安装验证套件（固定正/反/边界用例），只回报逐例结果、套件覆盖绑定状态与测试是否全过。'
        + '本工具只做技术自检：不激活（状态保持 CANDIDATE）、不写验证回执、不接受模型自报；'
        + '激活走操作者侧证据验收（scripts/knowledge-accept.mjs）或验证者通道。',
      parameters: {
        knowledgeId: { ...string_type, required: true },
        revision: { type: 'number', required: true },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(async () => {
          let record;
          try {
            record = knowledge.get({ pluginId: DVP_PLUGIN_ID }, args.knowledgeId, args.revision);
          } catch (error) {
            const message = error instanceof Error ? error.message : '';
            if (message.startsWith('KNOWLEDGE_'))
              throw new DvpError(message, `${message}：无法读取该修订（不存在、不可见或修订号无效），未运行任何用例。`);
            throw error;
          }
          // 技术自检只针对技术候选：非 CANDIDATE（含已激活/已撤回）不进入用例执行。
          if (record.state !== 'CANDIDATE')
            throw new DvpError('KNOWLEDGE_NOT_TECHNICAL_CANDIDATE', `该记录当前状态为 ${record.state}，技术自检只适用于 CANDIDATE。`);
          const results: Array<{ id: string; group: string; passed: boolean; error?: string }> = [];
          for (const testCase of dvpMethodSuite.cases) {
            try {
              // 与平台验证同一逐例比对方式：套件执行收独立克隆，异常按单例失败记账不中断。
              const actual = await dvpMethodSuite.execute(structuredClone(record), structuredClone(testCase));
              results.push({ id: testCase.id, group: testCase.group, passed: JSON.stringify(actual) === JSON.stringify(testCase.expected) });
            } catch {
              results.push({ id: testCase.id, group: testCase.group, passed: false, error: 'VALIDATION_EXECUTION_FAILED' });
            }
          }
          const testsPassed = results.every((result) => result.passed);
          const coverageBound =
            dvpMethodSuite.coverage?.some((entry) => entry.knowledgeId === args.knowledgeId && entry.candidateDigest === record.contentDigest) ?? false;
          return {
            ok: true,
            knowledgeId: args.knowledgeId,
            revision: args.revision,
            validatorId: dvpMethodSuite.id,
            validatorVersion: dvpMethodSuite.version,
            results,
            testsPassed,
            coverageBound,
            activation: 'NOT_ATTEMPTED',
            note: '技术自检：只运行已安装套件用例，不激活、不写回执。激活走操作者侧证据验收（scripts/knowledge-accept.mjs）或验证者通道。',
          };
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_knowledge_events',
      description: '读取指定 DVP 知识的最近学习/验证事件（捕获、种子冲突、验证失败、激活等），最新在前。',
      parameters: { knowledgeId: { ...string_type, required: true }, limit: { type: 'number' } },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() =>
          knowledge.events({ pluginId: DVP_PLUGIN_ID }, args.knowledgeId, 0, Math.min(args.limit ?? 50, 100)),
        );
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_status',
      description: 'dm-dvp 插件状态：版本、模板 schema 依据、数据边界与候选纪律。',
      parameters: {},
      output,
      async execute(_args, exec) {
        exec.signal.throwIfAborted();
        return run(() => ({
          version: DVP_PLUGIN_VERSION,
          templateSchema: 'docs/DVP-TEMPLATE-SCHEMA.md',
          research: 'docs/DVP-GENERATION-RESEARCH.md',
          boundaries: presenceNotices(),
          knowledge: { pluginId: DVP_PLUGIN_ID, seedVersion: seedState.version, topics: [...METHOD_TOPICS], seedState },
          discipline: '全部生成物为候选（CANDIDATE）；不伪报验证结果；UAT 用例由项目团队在行内留档执行。',
          harness: '本插件不限制 Harness 通用工具或模型能力；通用工具（文件、搜索、Shell、代码等）照常可用。以下仅列本插件提供的领域工具。',
          tools: [
            'dm_dvp_scan',
            'dm_dvp_read_protocol',
            'dm_dvp_read_workbook',
            'dm_dvp_overview',
            'dm_dvp_parse_workbook',
            'dm_dvp_validate_rules',
            'dm_dvp_suggest_cases',
            'dm_dvp_render_checks',
            'dm_dvp_write_workbook',
            'dm_dvp_methods',
            'dm_dvp_reconcile',
            'dm_dvp_knowledge_capture',
            'dm_dvp_knowledge_validate',
            'dm_dvp_knowledge_events',
          ],
        }));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_overview',
      description:
        `列出 DVP workbook 全部 sheet 及角色分类（${COVER_NOTE}）。不读取任何单元格内容；按任务需要决定是否继续读取某个 sheet。`,
      parameters: {
        directory: {
          ...string_type,
          required: true,
          description:
            '工作目录的绝对路径（例如 D:\\project\\company\\epro\\Project\\DXP-DSH）。必须是已存在的目录本身，不要填到文件；路径未知时先用 dm_dvp_scan 定位。',
        },
        workbookPath: {
          ...string_type,
          required: true,
          description:
            'DVP 模板工作簿的路径：可写相对 directory 的文件名（例如 "DVP_v2.xlsx"），也可写绝对路径，但必须落在 directory 内。不是方案 PDF，也不是 ALS 等其他工作簿。',
        },
        runId: {
          ...string_type,
          description: '可选：给出当前 Run ID 时登记本次读取事实（内容摘要+时刻，只留证，不影响返回内容也不拦截读取）。',
        },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        const result = await run(() => overviewDvpWorkbook(args.directory, args.workbookPath, exec.signal));
        report({
          runId: args.runId,
          tool: 'dm_dvp_overview',
          logicalName: args.workbookPath,
          contentDigest: (result as { sha256?: unknown }).sha256,
        });
        return result;
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_parse_workbook',
      description:
        `解析公司 DVP workbook 为规则 IR：跨字段规则（含 fire-when 结构化解析与诊断）、字段级规格、人工评审（${REVIEW_NOTE}）、动态规格与版本历史。未识别 sheet 只记录存在。limit 为每区每页条数（默认 200，最大 1000）；超过一页时按返回的 paging.nextOffset 与同一 section 继续读取，offset 必须配 section。aggregate total 覆盖全量。`,
      parameters: {
        directory: {
          ...string_type,
          required: true,
          description:
            '工作目录的绝对路径（例如 D:\\project\\company\\epro\\Project\\DXP-DSH）。必须是已存在的目录本身；路径未知时先用 dm_dvp_scan 定位。',
        },
        workbookPath: {
          ...string_type,
          required: true,
          description:
            'DVP 模板工作簿的路径：可写相对 directory 的文件名（例如 "DVP_v2.xlsx"）或绝对路径，但必须落在 directory 内。不是方案 PDF，也不是 ALS 等其他工作簿（那些用 dm_dvp_read_workbook）。',
        },
        limit: { type: 'number', description: '每区每页条数上限；默认 200，最大 1000。' },
        section: {
          ...string_type,
          enum: ['crossField', 'fieldLevel', 'manualReview', 'dynamic', 'versionHistory'],
          description: '翻页时指定要读取的业务区；指定后只返回该区，manualReview 合并两个人工评审 sheet。',
        },
        offset: {
          type: 'number',
          description: '该 section 的起始偏移，取上一页 paging.nextOffset；必须同时指定 section。',
        },
        runId: {
          ...string_type,
          description: '可选：给出当前 Run ID 时登记本次读取事实（内容摘要+时刻，只留证，不影响返回内容也不拦截读取）。',
        },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        const result = await run(() =>
          parseDvpWorkbook(args.directory, args.workbookPath, {
            limit: args.limit,
            offset: args.offset,
            section: args.section as DvpSection | undefined,
          }, exec.signal),
        );
        report({
          runId: args.runId,
          tool: 'dm_dvp_parse_workbook',
          logicalName: args.workbookPath,
          contentDigest: (result as { document?: { sha256?: unknown } }).document?.sha256,
        });
        return result;
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_validate_rules',
      description:
        '校验规则数组（dm_dvp_parse_workbook 输出的 crossField 或其子集，JSON 字符串）：完整性诊断 + fire-when 结构化解析。只报诊断，不改语义，不伪报通过。',
      parameters: {
        rulesJson: { ...string_type, required: true, description: '规则数组或 {crossField:[...]} 的 JSON 字符串。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() => {
          const rules = parseRulesJson(args.rulesJson);
          const enriched = rules.map(withLogicParse);
          return {
            summary: {
              rules: enriched.length,
              withIssues: enriched.filter((r) => r.issues.length || (r.logicParse?.diagnostics.length ?? 0)).length,
              structuredLogic: enriched.filter((r) => r.logicParse?.status === 'structured').length,
              freeformLogic: enriched.filter((r) => r.logicParse?.status === 'freeform').length,
            },
            rules: enriched.map((r) => ({
              id: r.id || '(no id)',
              queryType: r.queryType,
              issues: r.issues,
              logic: r.logicParse
                ? { status: r.logicParse.status, fields: r.logicParse.fields, diagnostics: r.logicParse.diagnostics }
                : null,
            })),
          };
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_suggest_cases',
      description:
        '为规则数组生成测试用例候选：正例（应触发）/反例（不应触发）/恰边界（结构化推导）与 unresolved（需人工设计）。候选从未在任何 EDC/UAT 执行，不构成验证证据。',
      parameters: {
        rulesJson: { ...string_type, required: true, description: '规则数组或 {crossField:[...]} 的 JSON 字符串。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() => suggestCases(parseRulesJson(args.rulesJson)));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_render_checks',
      description:
        '把规则数组渲染为目标 EDC 配置参考：rave-steps（Rave 风格检查步骤 variable/operator/value/joiner）或 generic-expression（归一化 fire-when）。AND/OR 混合嵌套标记 NEEDS_MANUAL_GROUPING、复合 NOT 标记 NEEDS_MANUAL_REWRITE，freeform 不渲染。结果仅供参考，不写入生产 EDC 配置。',
      parameters: {
        rulesJson: { ...string_type, required: true, description: '规则数组或 {crossField:[...]} 的 JSON 字符串。' },
        target: { ...string_type, required: true, enum: [...RENDER_TARGETS] },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() => renderChecks(parseRulesJson(args.rulesJson), args.target as (typeof RENDER_TARGETS)[number]));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_read_protocol',
      description:
        '读取方案 PDF 的文本层（语言随项目）。window 可选页区间（1-based 闭区间）。只返回文本层：表格、图表与版式信息不在其中；无文本层（扫描件）时明确 NEEDS_OCR，不做 OCR、不猜测内容；加密 PDF 拒绝（ENCRYPTED_PDF_UNSUPPORTED）；缺 ToUnicode 的字体以 U+FFFD 占位并计数。返回 sha256 与逐页文本。',
      parameters: {
        directory: { ...string_type, required: true },
        protocolPath: {
          ...string_type,
          required: true,
          description: 'PDF 路径（相对 directory 或绝对，但必须落在 directory 内）。',
        },
        startPage: { type: 'number', description: '起始页（1-based，可选）。' },
        endPage: { type: 'number', description: '结束页（含，可选）。' },
        runId: {
          ...string_type,
          description: '可选：给出当前 Run ID 时登记本次读取事实（内容摘要+时刻，只留证，不影响返回内容也不拦截读取）。',
        },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        const result = await run(() =>
          readProtocol(args.directory, args.protocolPath, {
            ...(args.startPage !== undefined ? { startPage: args.startPage } : {}),
            ...(args.endPage !== undefined ? { endPage: args.endPage } : {}),
          }),
        );
        report({
          runId: args.runId,
          tool: 'dm_dvp_read_protocol',
          logicalName: args.protocolPath,
          contentDigest: (result as { sha256?: unknown }).sha256,
        });
        return result;
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_scan',
      description:
        '列出工作目录内的输入文件并给出输入优先级清单 inputPlan（ALS=字段级规则主依据 priority 1；方案 PDF=规则语义主依据 1；DVP 模板/其他工作簿 2；aCRF=on-demand 仅 ALS 缺口时定点查页；空白 CRF=不读）。'
        + '只看存在与属性，不读内容：方案 PDF（protocol）、可读工作簿 .xlsx/.xlsm（workbook）、旧版或二进制工作簿 .xls/.xlsb 等（unsupportedWorkbook，需另存为 .xlsx 才能读取）；其他类型按扩展名计数。'
        + '不跟随符号链接，跳过点开头的目录与 node_modules。recursive=false 或 maxDepth=0 只看顶层；相关文件超过 500 个时截断并在 notices 标明。'
        + 'includeAlsSummary=true 时额外对 ALS 工作簿（最多 2 个）读取 sheet 清单与前 2 行表头（列名线索），仍是小窗口读取、不全量啃表。',
      parameters: {
        directory: {
          ...string_type,
          required: true,
          description:
            '工作目录的绝对路径（例如 D:\\project\\company\\epro\\Project\\DXP-DSH）。必须是已存在的目录本身；路径未知时先用 dm_dvp_scan 定位。本工具不接受 workbookPath 或 topic。',
        },
        recursive: { type: 'boolean', description: '默认 true。' },
        maxDepth: { type: 'number', description: '递归深度上限，默认 8，最大 32；0 = 只看顶层。' },
        includeAlsSummary: { type: 'boolean', description: '默认 false；true 时输出 ALS 结构摘要（sheet 清单+表头列名）。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() => scanInputs(args.directory, {
          ...(args.recursive !== undefined ? { recursive: args.recursive } : {}),
          ...(args.maxDepth !== undefined ? { maxDepth: args.maxDepth } : {}),
          ...(args.includeAlsSummary !== undefined ? { includeAlsSummary: args.includeAlsSummary } : {}),
        }));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_read_workbook',
      description:
        `读取目录内${READ_SCOPE_HEAD}的 sheet（ALS / 数据库结构等）。不给 sheetId：返回 sheet 清单（角色）。给 sheetId：返回整表，或 startRow/endRow 行窗口内的单元格（坐标、值、类型；公式只给表达式不给缓存值）、合并区、隐藏行列与警告。${READ_SCOPE_NOTE}大表请分窗口读（建议每窗 ≤ 1000 行）。仅支持 .xlsx/.xlsm。`,
      parameters: {
        directory: { ...string_type, required: true },
        workbookPath: { ...string_type, required: true, description: '工作簿路径（相对 directory 或绝对，但必须落在 directory 内）。' },
        sheetId: { ...string_type, description: '清单返回的 sheet id；省略时返回清单。' },
        startRow: { type: 'number', description: '行窗口起始（1-based，含）；须与 endRow 同时给出。' },
        endRow: { type: 'number', description: '行窗口结束（含）；须与 startRow 同时给出。' },
        runId: {
          ...string_type,
          description: '可选：给出当前 Run ID 时登记本次读取事实（内容摘要+时刻，只留证，不影响返回内容也不拦截读取）。',
        },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        const result = await run(() => {
          if (args.startRow === undefined && args.endRow === undefined) {
            return readInputWorkbook(args.directory, args.workbookPath, args.sheetId, undefined, exec.signal);
          }
          if (args.startRow === undefined || args.endRow === undefined) {
            throw new DvpError('WINDOW_INCOMPLETE', 'startRow 与 endRow 须同时给出');
          }
          return readInputWorkbook(args.directory, args.workbookPath, args.sheetId, {
            startRow: args.startRow,
            endRow: args.endRow,
          }, exec.signal);
        });
        report({
          runId: args.runId,
          tool: 'dm_dvp_read_workbook',
          logicalName: args.workbookPath,
          contentDigest: (result as { sha256?: unknown }).sha256,
        });
        return result;
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_write_workbook',
      description:
        '把规则 IR 写出为公司模板结构的 DVP 草稿工作簿（默认 8 sheet：Cover/Approval 脚手架 + Version History + Edit Checks + Field Level + Manual Review×2 + Dynamic；template 可按实物差量配置 sheet 集与列；提供 template.templatePath 时改为母本移植——生成数据行落进公司实物母本，治理页/列宽/样式/页可见性逐字节保留，回执逐页回报移植状态）。各内容区可为内联数组或文件引用（NDJSON/JSON 数组，路径相对 directory 且不得越界）——千级规则的全量物化走 bulk 引用，模型只产映射不逐条内联。生成物为候选（CANDIDATE）；TEST CASE/DM/DBD Comments 永远留空；辅助 sheet 不生成。outputPath 必须在 directory 内，默认拒绝覆盖。',
      parameters: {
        directory: { ...string_type, required: true },
        outputPath: {
          ...string_type,
          required: true,
          description: '目标 xlsx 路径（相对或绝对，但必须落在 directory 内）。',
        },
        documentJson: {
          ...string_type,
          required: true,
          description: [
            '工作簿内容 JSON，区键：{project?, template?, crossField?, fieldLevel?, manualReview?, manualReviewProgramming?, dynamic?, versionHistory?, subjectStatus?, matrix?}。',
            '区值两类写法：① 内联数组；② 文件引用字符串（相对 directory 的 NDJSON——每行一个 JSON 对象、空行跳过——或 JSON 数组文件，≤8MB，必须落在 directory 内，越界/缺文件/坏行按 BULK_REF_OUTSIDE_DIRECTORY/BULK_FILE_NOT_FOUND/BULK_FILE_BAD_LINE:<行号> 拒绝；成功后在结果 notices 回报 BULK_SOURCE:<区>=<相对路径>(<n> rows)）。千级规则一律走 ②。',
            'template（可选，模板差量配置）：{governanceOrder?: "cover-first"|"approval-first"（默认 cover-first；实物 V6.0 为 approval-first）, editChecksQueryType?: boolean（默认 true；V6.0 实物无 Query Type 列设 false）, fieldLevelSheetName?: string（默认 "Edit Checks(Field Level)"；V6.0 实物为 "Edit Checks Rave"，≤31 字符且不含 []:*?/\\）, dynamicSheetName?: string（默认 "Dynamic"；个别实物为 "Dynamics"，限制同上）, includeProgramming?: boolean（默认 true；V6.0 无 Programming 页设 false）, includeSubjectStatus?: boolean, includeMatrix?: boolean（默认 false；对应区有行时自动生成该页）, templatePath?: string（母本移植：公司实物 DVP 母本 xlsx 路径，相对 directory 且不得越界；设置后生成数据行落进母本对应页——治理页/样式/页可见性逐字节保留、数据行逐格沿用母本 s= 样式只换值；缺省映射 Edit Checks/Field Edit Checks/Manual Review/Dynamic 四页，可用 templateMapping 覆盖：[{templateSheet, generatedSheet, map?, headerRows?, maxCols?}]，map 为 {生成列下标: 母本列下标}，省略 map 按表头语义自动对齐。母本治理页不在映射内会逐字节保留并回报 UNMAPPED_GENERATED_SHEET）}。旋钮中性只约束工具不替调用方判断：调用方（模型）须在汇报中逐项说明各旋钮最终取值与依据（识别到的实物形态，或「未识别，用默认」），不得静默套默认。',
            'crossField 行：{id, formName, targetField, relatedFields?, queryType, discrepancyText, logic, visits?, changeMark?}；',
            'fieldLevel 行：{formOid, formName, fieldOid, preText?, controlType?, dataFormat?, isLog, isRequired, queryFutureDate, queryNonConformance, changeMark?}（布尔接受 true/false）；',
            'manualReview / manualReviewProgramming 行：{id, formName, reportDescription, discrepancyText?, logic?, visits?, relatedFields?, programming?:{assign?, columnHeading?}}（TEST CASE/DM/DBD 三列恒空）；',
            'dynamic 行：{id, formName, fieldName, type, visits?, discrepancyText?, condition?}，type 限 8 枚举 Dynamic Field/Dynamic Search list/Dynamic Page/Derivation/Dynamic Visit/Participant Status/Dynamic Option/Add Event，越枚举记 DYNAMIC_TYPE_UNRECOGNIZED 诊断；',
            'versionHistory 行：{version, date, modifiedBy?, comments?}；',
            'subjectStatus 行：{status, condition}（受试者状态定义，条件用【表单.字段】记法）；matrix 行：{id, folder?, oid?, forms?: string[]}（访视→表单矩阵，folder 亦接受实物拼写 folrder，forms 可为分号/换行分隔文本）；',
            'project：{studyCode?, studyTitle?, protocolNumber?, sponsor?, dvpVersion?, dvpDate?, createdBy?}。零编造纪律：versionHistory 只写有输入证据的行（协议版本/日期 + 本次生成行），实物惯例是历史版本行由人类维护、日期列留空。',
            '填列义务：各规则页的 visits 列（Visit(s)/Visits Applied To）逐条都要交代——从输入证据（访视×表单矩阵、访视激活配置、事件窗口定义）推导真实访视名填入，概括词不算数；个别行推导不出就留空并列入待确认清单，不猜名，也不因个别行缺证据放弃整列。写簿结果 columnFidelity 按列回报空值率与空值行标识（emptyKeys=待确认清单底稿）；ALL_EMPTY/PARTIAL 必须在交付汇报中处置（回填/待确认/说明依据），整列静默空是缺陷。',
            '宽容别名：form→formName、fields→targetField(首)+relatedFields(余)、message→discrepancyText、targetedField→targetField、crfPageDomain→formName（dynamic）、author/by→modifiedBy、change/description→comments、code→studyCode、name/title→studyTitle、protocolNo/registry→protocolNumber、version→dvpVersion、date→dvpDate。',
            '未识别键照常写出能识别的部分，并在结果 notices 逐条列出未识别键（UNKNOWN_KEYS_IGNORED）供核对；issues 是带诊断的行数统计，覆盖已存在文件需显式 overwrite:true。',
          ].join(''),
        },
        overwrite: { type: 'boolean', description: '默认 false；显式 true 才允许覆盖已存在文件。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() =>
          writeDvpWorkbook(args.directory, args.outputPath, args.documentJson, { overwrite: args.overwrite }),
        );
      },
    }),
  );
}

// KA15 黄金集需要的自持知识导出（平台种子单一来源仍是 knowledge-seeds.ts）。
export { dvpSeeds, dvpKnowledgeContribution, DVP_PLUGIN_ID, DVP_SEED_VERSION } from './knowledge-seeds.js';
