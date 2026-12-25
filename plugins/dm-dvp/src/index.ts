/** dm-dvp 插件入口：公司 DVP 工作簿 → 规则 IR → 校验 → 用例候选。
 *  生成物一律 CANDIDATE；工作簿内容按原值返回，数据授权由部署/IT 源头负责（ADR-0001）。
 *  不限制 Harness 的通用工具或模型能力；本插件只提供领域工具与方法知识。 */
import type { Context } from '@deepseek-ai/cordis';
import { defineTool, type InferValue } from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-skill';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import { WorkbookError } from '@ec-clinical/platform-workbook';
import { DvpError, overviewDvpWorkbook, parseDvpWorkbook, presenceNotices, type DvpSection } from './parse.js';
import { RulesInputError, parseRulesJson, withLogicParse, isBlockingIssue } from './rules.js';
import { suggestCases } from './cases.js';
import { deriveAlsInputExpectation, readInputWorkbook, scanInputs } from './inputs.js';
import { writeDvpWorkbook, resolveWithinDirectory, assertWorkspaceRoot, type RegistryTemplate, type FormalChainOptions } from './write.js';
import { renderChecks, RENDER_TARGETS } from './render.js';
import { readProtocol } from './protocol.js';
import { checkCoverageAgainstInputExpectation, parseCoverageManifest, materializeUniversalRules, reconcileCoverage, pageRulesFromSections, unknownAlsAnchorRefs, COVERAGE_GUARDRAIL_RATIO, type CoveragePage } from './coverage.js';
import { assertExclusiveManifestInput, assertTemporalScanArgs, inputExpectationUnavailableReceipt, ruleValidationStatus } from './generation-contract.js';
import { temporalPage, temporalSummary } from './als-temporal-page.js';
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
import { materializeScenarioCard, MATERIALIZER_INPUT_INVALID, type MaterializeScenarioCardInput } from './card-materializer.js';
import { COMPARE_ROUND_TOOL_NAME, executeCompareRoundTool, isWithin } from './compare/tool.js';
import { ATTRIBUTE_ROUND_TOOL_NAME, executeAttributeRoundTool } from './compare/attribution.js';
import {
  LEARNING_CASE_TOOL_NAME,
  buildFreshCaseRequest,
  executeLearningCaseTool,
  openFreshCase,
  type LearningCaseKnowledge,
  type LearningCaseRuntime,
} from './learning-case-tool.js';
import { validateRoleReasoning } from './knowledge-reasoning-bridge.js';
import { CARD_SCENARIO_FAMILIES, type SafeCaptureInput } from '@ec-clinical/platform-knowledge/safety';
import { isClinicalConsumer, searchPluginPinned } from '@ec-clinical/platform-knowledge/cordis';
import { recordKnowledgeFeedback } from './feedback-writer.js';
import { knowledgeRefRequired, KNOWLEDGE_REF_REQUIRED } from './knowledge-ref-policy.js';
import { assertRetrievalGateRecorded } from './retrieval-gate.js';

export const name = 'ec-clinical-dm-dvp';
export const inject = ['tools', 'skills', 'clinicalKnowledge'];

/** 随包 package.json 的版本：dm_dvp_status 如实上报，不再手写一份会过期的版本号。 */
export const DVP_PLUGIN_VERSION: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/** R6 合约：一次写、写后不改。按工作区目录记录已成功的写簿回执；同一工作区的第二次写簿直接拒绝，
 *  杜绝 R4/R5 出现的“先写异常中间版本、再改写最终件”（写后补写/重写会与对比结果耦合）。 */
const writtenWorkbooks = new Map<string, { status: 'writing' | 'written'; target: string; sha256: string }>();

/** 交互式捕获只接受安全抽象六字段与幂等键；项目/来源/原文等字段一律拒绝（不靠工具 schema 兜底）。 */
const SAFE_CAPTURE_KEYS = new Set([
  'schemaVersion', 'idempotencyKey', 'applicability', 'method', 'validationStrategy', 'limitations', 'syntheticCases', 'version',
  // ADR-0005 D3：来源个案与项目作用域是 schema 强制键，必须放行；缺失由服务层显式拒绝。
  'sourceCaseId', 'projectId',
  // 缺陷 g：沉淀输入合同——必须引用本轮差异集 manifest（对比先于沉淀，机制性堵住「模型觉得值得记」）。
  'directory', 'diffManifestPath',
  // P0-P4/AF-2 受控元数据通道：facet topics 与卡元数据。topics 是否生效由已安装目录检查器核准
  // (abstraction, topics) 对裁决；cardMeta 封闭键校验在平台 parseCardMeta（KNOWLEDGE_CARD_META_INVALID）。
  'topics', 'cardMeta',
  // R6 合约：title 必填——审核面必须能按内容化标题区分候选，不能只用平台模板化的 `Safe abstraction <version>`。
  'title',
  // 岗位与场景维度：带入平台安全捕获 context（不进入抽象正文）。
  'roleId', 'scenario',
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
  sourceCaseId?: string;
  projectId: string;
  directory: string;
  diffManifestPath: string;
  topics: string[];
  title: string;
  cardMeta?: unknown;
  roleId?: string;
  scenario?: string;
}
function safeCaptureInput(args: SafeCaptureArgs): SafeCaptureInput {
  if (args.schemaVersion !== 1 || Object.keys(args).some((key) => !SAFE_CAPTURE_KEYS.has(key)))
    throw new DvpError('KNOWLEDGE_SAFE_SHAPE_INVALID', '只接受安全抽象六字段、idempotencyKey、sourceCaseId/projectId、directory/diffManifestPath 与 topics/cardMeta');
  if (args.sourceCaseId !== undefined && typeof args.sourceCaseId !== 'string')
    throw new DvpError('KNOWLEDGE_SAFE_SHAPE_INVALID', 'sourceCaseId 必须是字符串：只能从 PENDING 学习个案提案');
  if (typeof args.projectId !== 'string' || !args.projectId.trim())
    throw new DvpError('KNOWLEDGE_SAFE_SHAPE_INVALID', 'projectId 必填：须为平台项目 UUID（不是项目名/代号），与个案所属项目一致');
  if (typeof args.directory !== 'string' || !args.directory.trim() || typeof args.diffManifestPath !== 'string' || !args.diffManifestPath.trim())
    throw new DvpError('KNOWLEDGE_SAFE_SHAPE_INVALID', 'directory 与 diffManifestPath 必填：沉淀必须引用本轮差异集 manifest（对比先于沉淀）');
  const syntheticCases = args.syntheticCases.map((item) => {
    const input = item?.input,
      expected = item?.expected;
    if (typeof input !== 'string' || typeof expected !== 'string')
      throw new DvpError('KNOWLEDGE_SAFE_SHAPE_INVALID', 'syntheticCases 每项必须是 {input,expected} 字符串对');
    return { input, expected };
  });
  // R6 合约：title/topics 必填且非空——审核面必须能仅凭标题/主题区分候选，不能落成空 topics 或模板化标题。
  if (typeof args.title !== 'string' || !args.title.trim() || args.title.trim().length > 200)
    throw new DvpError('KNOWLEDGE_SAFE_SHAPE_INVALID', 'title 必填：1–200 字符的内容化标题（去项目化，不得为空或用 Safe abstraction 模板标题）');
  if (!Array.isArray(args.topics) || !args.topics.length || args.topics.some((t) => typeof t !== 'string' || !t.trim()))
    throw new DvpError('KNOWLEDGE_SAFE_SHAPE_INVALID', 'topics 必填：非空字符串数组（词形与目录核准由平台服务层裁决）');
  // P0-P4/AF-2：受控元数据通道——工具层只做形状封闭校验；topics 是否生效由已安装目录检查器
  // 核准 (abstraction, topics) 对裁决，cardMeta 封闭键校验在平台 parseCardMeta。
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
    title: args.title.trim(),
    topics: args.topics.map((t) => t.trim()),
    ...(args.cardMeta !== undefined ? { cardMeta: args.cardMeta as SafeCaptureInput['cardMeta'] } : {}),
  };
}

/** 缺陷 g：沉淀输入合同——本轮差异集 manifest（口径 docs/DVP-RULE-COUNTING-SPEC.md §差异集）。
 *  封闭形状硬校验；differing 合计为 0 拒绝（无差异无可沉淀，且 0 差异按 R4 教训须走过程审计怀疑抄袭）。
 *  基线必须等于平台模板注册表登记的已交付母本 sha256，产物必须真实落盘且 sha256 实算一致——
 *  模型自造基线/虚报产物一律拒绝。校验只证「对比发生过、差异非零」，不代做归因结论。 */
const DIFF_MANIFEST_KEYS = new Set(['schemaVersion', 'kind', 'roundId', 'runId', 'baseline', 'generated', 'pages', 'attribution', 'rulesRef', 'rulesSha256']);
const DIFF_PAGE_KEYS = new Set([
  'page', 'baselineRows', 'generatedRows', 'matched', 'differing',
  'coverage', 'structuralCoverageRate', 'observedDifferences', 'baselineMissing', 'extra',
]);
const DIFF_PAGE_SET = new Set(['EditChecks', 'FieldEditChecks', 'ManualReview', 'Dynamic']);
const DIFF_ATTRIBUTION_KEYS = new Set(['t1', 't2', 't3', 'templateDrift', 'pluginDefect', 'unclassified']);
const DIFF_ARM_KEYS = new Set(['path', 'sha256']);
const DIFF_COVERAGE_KEYS = ['baseline', 'generated', 'covered', 'missing', 'extra'] as const;
type BaselineShaVerifier = (declaredBaselineSha256: string) => Promise<boolean> | boolean;
const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;
function validateOptionalPageFields(page: Record<string, unknown>, index: number): void {
  if (page.coverage !== undefined) {
    const coverage = page.coverage;
    if (!coverage || typeof coverage !== 'object' || Array.isArray(coverage))
      throw new DvpError('DIFF_MANIFEST_INVALID', `pages[${index}].coverage 必须是对象`);
    const record = coverage as Record<string, unknown>;
    for (const key of DIFF_COVERAGE_KEYS) {
      if (!isNonNegativeInteger(record[key]))
        throw new DvpError('DIFF_MANIFEST_INVALID', `pages[${index}].coverage.${key} 必须是非负整数`);
    }
  }
  if (page.structuralCoverageRate !== undefined && page.structuralCoverageRate !== null
    && (typeof page.structuralCoverageRate !== 'number' || !Number.isFinite(page.structuralCoverageRate)))
    throw new DvpError('DIFF_MANIFEST_INVALID', `pages[${index}].structuralCoverageRate 必须是数字或 null`);
  if (page.observedDifferences !== undefined) {
    if (!page.observedDifferences || typeof page.observedDifferences !== 'object' || Array.isArray(page.observedDifferences))
      throw new DvpError('DIFF_MANIFEST_INVALID', `pages[${index}].observedDifferences 必须是对象`);
    for (const [key, value] of Object.entries(page.observedDifferences as Record<string, unknown>)) {
      if (!isNonNegativeInteger(value))
        throw new DvpError('DIFF_MANIFEST_INVALID', `pages[${index}].observedDifferences.${key} 必须是非负整数`);
    }
  }
  for (const field of ['baselineMissing', 'extra'] as const) {
    const list = page[field];
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new DvpError('DIFF_MANIFEST_INVALID', `pages[${index}].${field} 必须是数组`);
    for (const [itemIndex, item] of list.entries()) {
      if (!item || typeof item !== 'object' || Array.isArray(item))
        throw new DvpError('DIFF_MANIFEST_INVALID', `pages[${index}].${field}[${itemIndex}] 必须是对象`);
      const record = item as Record<string, unknown>;
      if (!isNonNegativeInteger(record.row) || typeof record.keyHash !== 'string' || typeof record.dimension !== 'string')
        throw new DvpError('DIFF_MANIFEST_INVALID', `pages[${index}].${field}[${itemIndex}] 形状不符`);
    }
  }
}
export interface DiffEvidenceSummary {
  roundId: string;
  runId: string;
  sha256: string;
  differingTotal: number;
  pages: Array<{ page: string; baselineRows: number; generatedRows: number; matched: number; differing: number }>;
  attribution: Record<string, number>;
}
/** 差异集证据路径解析：相对路径落在 directory 内；绝对路径（对照工具产出的 manifest 写绝对路径）
 *  允许落在进程工作目录内；存在路径先取真实路径再比较边界。 */
function resolveEvidenceArtifact(
  base: string,
  ref: string,
  options: { allowExternalArtifacts?: boolean },
  code: string,
  message: string,
): string {
  const resolved = isAbsolute(ref) ? resolvePath(ref) : resolvePath(base, ref);
  if (isWithin(base, resolved)) return resolved;
  if (options.allowExternalArtifacts && isAbsolute(ref) && isWithin(process.cwd(), resolved)) return resolved;
  throw new DvpError(code, message);
}
async function validateDiffEvidence(
  base: string,
  diffManifestPath: string,
  verifyBaseline: BaselineShaVerifier,
  options: { allowExternalArtifacts?: boolean } = {},
): Promise<DiffEvidenceSummary> {
  let manifestPath: string;
  try {
    manifestPath = resolveWithinDirectory(base, diffManifestPath, 'DIFF_MANIFEST_OUTSIDE_DIRECTORY');
  } catch {
    throw new DvpError('DIFF_MANIFEST_OUTSIDE_DIRECTORY', '差异集 manifest 必须落在 directory 内');
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(manifestPath);
  } catch {
    throw new DvpError('DIFF_MANIFEST_NOT_FOUND', `差异集 manifest 不存在：${diffManifestPath}（先跑 scripts/dvp-round-comparison.mjs 产出本轮对比）`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new DvpError('DIFF_MANIFEST_INVALID', '差异集 manifest 不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new DvpError('DIFF_MANIFEST_INVALID', 'manifest 必须是对象');
  const rec = parsed as Record<string, unknown>;
  for (const k of Object.keys(rec)) if (!DIFF_MANIFEST_KEYS.has(k)) throw new DvpError('DIFF_MANIFEST_INVALID', `manifest 未识别键：${k}`);
  if (rec.schemaVersion !== 1) throw new DvpError('DIFF_MANIFEST_INVALID', 'schemaVersion 必须 1');
  if (rec.kind !== 'dvp-round-diff') throw new DvpError('DIFF_MANIFEST_INVALID', 'kind 必须 dvp-round-diff（由 dvp-round-comparison.mjs 产出）');
  const roundId = typeof rec.roundId === 'string' && rec.roundId.trim() ? rec.roundId.trim() : '';
  const runId = typeof rec.runId === 'string' && rec.runId.trim() ? rec.runId.trim() : '';
  if (!roundId || !runId) throw new DvpError('DIFF_MANIFEST_INVALID', 'roundId 与 runId 必填');
  for (const arm of ['baseline', 'generated'] as const) {
    const v = rec[arm];
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new DvpError('DIFF_MANIFEST_INVALID', `${arm} 必须是对象`);
    for (const k of Object.keys(v as Record<string, unknown>)) if (!DIFF_ARM_KEYS.has(k)) throw new DvpError('DIFF_MANIFEST_INVALID', `${arm} 未识别键：${k}`);
    const sha = (v as Record<string, unknown>).sha256;
    if (typeof sha !== 'string' || !/^[a-f0-9]{64}$/i.test(sha)) throw new DvpError('DIFF_MANIFEST_INVALID', `${arm}.sha256 必须是 64 位十六进制`);
    const path = (v as Record<string, unknown>).path;
    if (typeof path !== 'string' || !path.trim()) throw new DvpError('DIFF_MANIFEST_INVALID', `${arm}.path 必须是非空字符串`);
  }
  // 基线必须是平台模板注册表已登记的母本版本（任一已注册版本）。模型自造 baseline（例如拿 ALS
  // 或生成件当基线）一律拒绝：自学习/自证差异不构成可沉淀证据。
  const declaredBaselineSha = String((rec.baseline as Record<string, unknown>).sha256).toLowerCase();
  if (!(await verifyBaseline(declaredBaselineSha)))
    throw new DvpError(
      'DIFF_BASELINE_NOT_DELIVERED',
      `差异集基线 sha256=${declaredBaselineSha} 不是平台模板注册表已登记母本。`
      + '对比基线必须是操作者交付的真实 DVP（经 /templates/register 注册的母本）；不得用 ALS、生成件或自造文件充当基线。',
    );
  // 产物必须真实存在于 directory 内且与 manifest 声明一致（防止"声称对比了某产物"却没有落盘文件）。
  const generatedRef = String((rec.generated as Record<string, unknown>).path);
  const generatedPath = resolveEvidenceArtifact(
    base,
    generatedRef,
    options,
    'DIFF_GENERATED_OUTSIDE_DIRECTORY',
    'generated.path 必须落在 directory 内',
  );
  let generatedBytes: Buffer;
  try {
    generatedBytes = readFileSync(generatedPath);
  } catch {
    throw new DvpError('DIFF_GENERATED_NOT_FOUND', `generated.path 文件不存在：${String((rec.generated as Record<string, unknown>).path)}`);
  }
  const actualGeneratedSha = createHash('sha256').update(generatedBytes).digest('hex');
  if (actualGeneratedSha !== String((rec.generated as Record<string, unknown>).sha256).toLowerCase())
    throw new DvpError(
      'DIFF_GENERATED_SHA_MISMATCH',
      `generated.sha256 与盘上产物不一致（声明 ${String((rec.generated as Record<string, unknown>).sha256)}，实算 ${actualGeneratedSha}）：对比对象必须就是本轮产物。`,
    );
  if (!Array.isArray(rec.pages) || rec.pages.length === 0) throw new DvpError('DIFF_MANIFEST_INVALID', 'pages 必须是非空数组');
  const pages: DiffEvidenceSummary['pages'] = [];
  for (const [i, item] of rec.pages.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new DvpError('DIFF_MANIFEST_INVALID', `pages[${i}] 必须是对象`);
    const p = item as Record<string, unknown>;
    for (const k of Object.keys(p)) if (!DIFF_PAGE_KEYS.has(k)) throw new DvpError('DIFF_MANIFEST_INVALID', `pages[${i}] 未识别键：${k}`);
    const page = typeof p.page === 'string' ? p.page : '';
    if (!DIFF_PAGE_SET.has(page)) throw new DvpError('DIFF_MANIFEST_INVALID', `pages[${i}].page 不在枚举：${page}`);
    for (const field of ['baselineRows', 'generatedRows', 'matched', 'differing'] as const) {
      if (typeof p[field] !== 'number' || !Number.isInteger(p[field]) || (p[field] as number) < 0)
        throw new DvpError('DIFF_MANIFEST_INVALID', `pages[${i}].${field} 必须是非负整数`);
    }
    validateOptionalPageFields(p, i);
    pages.push({
      page,
      baselineRows: p.baselineRows as number,
      generatedRows: p.generatedRows as number,
      matched: p.matched as number,
      differing: p.differing as number,
    });
  }
  const differingTotal = pages.reduce((s, p) => s + p.differing, 0);
  if (differingTotal === 0)
    throw new DvpError('CAPTURE_EMPTY_DIFF_REFUSED', '本轮差异为 0：无差异无可沉淀；且 0 差异按过程审计纪律须先排除抄袭（对照已交付件读取足迹），不允许直接沉淀。');
  if (!rec.attribution || typeof rec.attribution !== 'object' || Array.isArray(rec.attribution))
    throw new DvpError('DIFF_MANIFEST_INVALID', 'attribution 必须是对象');
  const attribution: Record<string, number> = {};
  for (const [k, v] of Object.entries(rec.attribution as Record<string, unknown>)) {
    if (!DIFF_ATTRIBUTION_KEYS.has(k)) throw new DvpError('DIFF_MANIFEST_INVALID', `attribution 未识别键：${k}`);
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new DvpError('DIFF_MANIFEST_INVALID', `attribution.${k} 必须是非负整数`);
    attribution[k] = v;
  }
  for (const k of DIFF_ATTRIBUTION_KEYS) if (attribution[k] === undefined) attribution[k] = 0;
  const attributed = Object.values(attribution).reduce((s, v) => s + v, 0);
  if (attributed !== differingTotal)
    throw new DvpError('DIFF_MANIFEST_INVALID', `attribution 合计 ${attributed} ≠ pages.differing 合计 ${differingTotal}：每条差异都要归因（口径 §三分账）`);
  // This tool accepts one abstraction, not a selection of items. Aggregates cannot
  // prove which items in a mixed batch are transferable. Require a T2-only batch.
  if (attribution.t2 !== differingTotal)
    throw new DvpError('DIFF_T2_REQUIRED', '通用候选只接受逐条确认为 T2 的差异集。混合归因需先拆分并单独复核。');
  if (rec.rulesRef !== undefined || rec.rulesSha256 !== undefined) {
    if (typeof rec.rulesRef !== 'string' || typeof rec.rulesSha256 !== 'string')
      throw new DvpError('DIFF_MANIFEST_INVALID', '逐条差异证据不完整');
    const rulesPath = resolveEvidenceArtifact(
      base,
      rec.rulesRef,
      options,
      'DIFF_MANIFEST_OUTSIDE_DIRECTORY',
      '逐条差异证据必须落在 directory 内',
    );
    const rules = readFileSync(rulesPath);
    if (createHash('sha256').update(rules).digest('hex') !== rec.rulesSha256)
      throw new DvpError('DIFF_MANIFEST_INVALID', '逐条差异证据摘要不一致');
    const seen = new Set<string>();
    for (const line of rules.toString('utf8').trim().split(/\r?\n/)) {
      const row = JSON.parse(line);
      const page = pages.find(item => item.page === row.page);
      if (!page || seen.has(page.page) || !Array.isArray(row.baselineMissing) || !Array.isArray(row.extra)
        || row.baselineMissing.length + row.extra.length !== page.differing || row.matched !== page.matched)
        throw new DvpError('DIFF_MANIFEST_INVALID', '逐条差异与分页合计不符');
      seen.add(page.page);
    }
    if (seen.size !== pages.length) throw new DvpError('DIFF_MANIFEST_INVALID', '逐条差异缺页');
  }
  return {
    roundId,
    runId,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    differingTotal,
    pages,
    attribution,
  };
}

/** 读取参照片段：有归因结果取其中 T2 条目的行文本（过滤 null）；否则取归因模板全部条目文本。 */
function reasoningReferenceTexts(base: string, roundId: string): string[] {
  const attributionPath = join(base, `round-${roundId}-attribution.json`);
  const useAttribution = existsSync(attributionPath);
  const sourcePath = useAttribution ? attributionPath : join(base, `round-${roundId}-attribution.template.json`);
  try {
    const parsed = JSON.parse(readFileSync(sourcePath, 'utf8')) as { items?: unknown };
    if (!Array.isArray(parsed.items)) return [];
    return parsed.items
      .filter((item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === 'object' && !Array.isArray(item))
      .filter((item) => !useAttribution || item.class === 't2')
      .map((item) => item.text)
      .filter((text): text is string => typeof text === 'string');
  } catch {
    return [];
  }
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
/** r10-I2（主控裁决）：宿主服务通道只经 ctx.get 合法读取——get 缺席/抛错=通道不可用（undefined），
 *  绝不回落裸属性读、不用工具参数顶替身份；取值异常不影响工具照常运行（可选留证如实标 UNAVAILABLE）。 */
function ctxService(ctx: Context, name: string): Record<string, unknown> | undefined {
  const get = (ctx as unknown as { get?: (name: string) => unknown }).get;
  if (typeof get !== 'function') return undefined;
  try {
    const value = get.call(ctx, name);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
/** r10-I5：服务方法守卫（§9 小函数）——候选带指定名字的函数属性才视为通道可用；返回"目标对象+
 *  窄化方法"小视图，调用经 target 保留 this（服务是类方法）。不整体断言候选对象类型（修 TS2352）、
 *  不用 any、不用双断言；候选缺席或属性缺失/非函数返回 undefined。 */
function serviceMethod<M>(
  candidate: Record<string, unknown> | undefined,
  key: string,
  isMethod: (value: unknown) => value is M,
): { target: Record<string, unknown>; method: M } | undefined {
  if (!candidate) return undefined;
  const method = candidate[key];
  return isMethod(method) ? { target: candidate, method } : undefined;
}
const isReadReceiptMethod = (value: unknown): value is ReadReceiptSink['recordReadReceipt'] =>
  typeof value === 'function';
function receiptSink(ctx: Context): ReadReceiptSink | undefined {
  const found = serviceMethod(ctxService(ctx, 'platformControl'), 'recordReadReceipt', isReadReceiptMethod);
  if (!found) return undefined;
  return { recordReadReceipt: (input) => found.method.call(found.target, input) };
}
/** r10-I3：读取留证通道状态如实回报——QUEUED=已上报；UNAVAILABLE=通道缺席或上报失败（显式提示，
 *  不伪造已留证）；undefined=本次未给 runId 或回执字段不完整，未尝试上报、回执不加提示字段。
 *  r10-I5（主控裁决）：回执严格分判——控制面 recordReadReceipt 同步登记，成功回执形状
 *  {recorded:true, duplicate:boolean}（platform-control/src/service.ts）；不合形、recorded:false、
 *  void、抛错一律 UNAVAILABLE。留证非门禁：任何结果都不阻断读取、不改变返回内容。 */
function reportRead(
  sink: ReadReceiptSink | undefined,
  input: { runId?: string; tool: string; logicalName: unknown; contentDigest: unknown },
): 'QUEUED' | 'UNAVAILABLE' | undefined {
  if (
    typeof input.runId !== 'string' || !input.runId
    || typeof input.logicalName !== 'string' || typeof input.contentDigest !== 'string'
  ) return undefined;
  if (!sink) return 'UNAVAILABLE';
  try {
    // QUEUED=同步已登记（duplicate:true 表示幂等重报，同属已登记）；其余一律 UNAVAILABLE。
    const receipt = sink.recordReadReceipt({
      runId: input.runId,
      tool: input.tool,
      logicalName: input.logicalName,
      contentDigest: input.contentDigest,
      at: new Date().toISOString(),
    }) as { recorded?: unknown } | undefined;
    return receipt && receipt.recorded === true ? 'QUEUED' : 'UNAVAILABLE';
  } catch {
    // 留证不是门禁：登记失败（如 Run 不存在）不得改变读取结果。
    return 'UNAVAILABLE';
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
const isRuleUsageMethod = (value: unknown): value is RuleUsageSink['recordRunRuleUsage'] =>
  typeof value === 'function';
function ruleUsageSink(ctx: Context): RuleUsageSink | undefined {
  const found = serviceMethod(ctxService(ctx, 'platformControl'), 'recordRunRuleUsage', isRuleUsageMethod);
  if (!found) return undefined;
  return { recordRunRuleUsage: (input) => found.method.call(found.target, input) };
}

const SKILL_CONTENT = `# dm-dvp（资深临床数据管理编制角色）

## 编制职责与硬约束
- 以资深临床 DM 身份在 Harness 中编制；先确认方案版本、ALS 版本、目标 EDC、交付语言与模板版本，原始字段/访视标识保持原样。
- 仅用 Run 授权输入；受试者级记录、人工 DVP 成品/评分材料（baseline）不得读取或进入上下文。
- 知识检索是参考性的适用性评估，不是固定流程：检索主题与次数自选，dm_dvp_methods（Run 固定快照）与 platform_knowledge_search（pluginId=dm-dvp）都可用；ACTIVE 知识与种子一律按适用性评估后参考，项目证据优先；逐条判断适用前提、反例与证据槽位，零命中如实记「已检索、零命中」。写簿与应写清单会校验本 Run 已有 ≥1 条检索记录（现状如实：没有记录会拒绝），检索与引用都不代表知识已被采用。
- 全量覆盖硬约束：必须逐页覆盖 ALS 全部 active 表单/字段/检查，禁止抽样、示例式截断或缩量；上下文不足时分窗口读取或 bulk 分批写入，覆盖范围不得减少；不得用「已写条数 = 清单锚点数」恒等自证完成（coverage_plan 与 write_workbook 按 ALS 独立计数拒绝缩水）。
- FieldEditChecks 以字段为单位；EditChecks 按独立触发条件/动作拆行；ManualReview 一行对应一个表单主题，正文用编号列出若干原子核查项；Dynamic 粒度按目标模板口径。保留源规则身份、输出分支身份与显示编号。
- 粗稿后用 dm_dvp_reconcile 对账，用 dm_dvp_write_workbook preview 预审模板/覆盖/规则，集中修订后正式生成传 expectedSha256；草稿始终等待人工审核者定稿。
- 模板映射硬约束：templateMapping 的 generatedSheet 必须等于实际生成页名（字段级页即 fieldLevelSheetName；母本页 Edit Checks Rave 与生成页同名时自映射，不得映射到 Field Edit Checks）；10 列 ALS 字段级母本须设 fieldLevelLayout:"als"；显式 map 不得把义务/业务列（Query Nok、Discrepancy Text、Related Fields、字段级布尔列）错位；映射缺失或列角色冲突直接阻断。必须使用平台模板注册表母本：注册表能解析到母本时禁止 template.useRegistry=false 退回无母本骨架（TEMPLATE_REGISTRY_REQUIRED）——母本映射/移植失败按报错停下修复输入与映射，不得绕过；母本字段级页名（Edit Checks Rave / Field Edit Checks）在缺省映射下按母本实际页名自动识别，用母本页名书写，不得把生成页名与母本页名混用。
- 覆盖锚点硬约束（R14）：每行规则必须带 anchorRef=对应锚点 anchorId，或 id 等于锚点 ref，否则按锚外写 COVERAGE_UNCOVERED_ROWS 拒写；三个规则页（EditChecks / ManualReview / Dynamic）锚点须各 >0 且 source:"ALS" 的 anchor.ref 必须命中 ALS active 真实 id（字段 formOid.fieldOid / 检查 checkName / 派生 derivationName，未知 ref 拒收 COVERAGE_ANCHOR_REF_UNKNOWN）；工作目录存在 ALS 输入时写簿必须带 coverage 应写清单，缺失直接 COVERAGE_PLAN_REQUIRED（不按聚合行数放行）；已写/锚点须落在 [0.95, 1.5]，锚外写/重复 anchorRef 一律拒。
- 命名与口径遵循临床业务标准：DVP 字段 OID 命名遵循 SDTM 变量名（2 位域代码前缀 + 后缀，不超过 8 字符）；日期按 ISO 8601 且允许部分日期，日期核查不得假定必为完整日期；--STAT 用 NOT DONE；性别码表 F / M / INTERSEX / U；单位取值用 UCUM 规范化子集；访视名由申办方自定义，同一项目内保持一致；AE 编码链 AETERM → AEMODIFY → AEDECOD（MedDRA 首选术语）→ AEBODSYS（系统器官分类）。

## 输入与工具
- dm_dvp_scan 列目录与 inputPlan（includeAlsSummary 可取 ALS sheet/表头）；方案用 dm_dvp_read_protocol 分页读（只读文本层；扫描件/加密/编码缺失如实报）；旧版 .xls（二进制）不能直接读取，需另存为 .xlsx。时间/访视规则的 temporalOffset 分页是可选助手（显式给 offset 含 0 即返回 ALS 源同源识别投影；续页须带上一页 temporalDigest 作 expectedTemporalDigest，源已变拒绝），不经过分页也可直接依据 ALS/方案证据撰写；分页投影是识别与未核计数，不是验证结论。
- 工作簿用 dm_dvp_read_workbook 读（先 sheet 清单，大表 startRow/endRow 分窗口）。${SKILL_BOUNDARY_READ}
- dm_dvp_overview/parse_workbook/validate_rules/suggest_cases/render_checks 提供模板 IR、校验与用例/配置参考；写簿缺省用注册表最新版母本，带 coverage 强制对账+量级护栏+ALS 独立计数防缩水。
- 方法知识：dm_dvp_methods 按 Run 固定快照返回 ACTIVE 知识（CANDIDATE 不检索）；capture 必带差异集 manifest，validate 仅自检不激活，候选不会当场激活。
- 规则对账（KT-3）：dm_dvp_reconcile 产出可复算 matrixDigest 的规则采用矩阵（validated 恒为 false，验证结论只来自验证回执或独立评分；telemetry=QUEUED 只表示插件已上报规则采用账，不等于平台已落账、更不等于 validated）。
- 生成前先出应写清单（dm_dvp_coverage_plan）：锚点来自 ALS/方案全量消化，T1 统一规则由插件物化。
- 生成契约（清单与窗口）：dm_dvp_coverage_plan 的 manifestPath 与 anchorsJson 是唯一清单输入路径——二选一，同给直接拒绝（COVERAGE_MANIFEST_INVALID），清单顶层封闭形状（counts/note 等未知键一律拒收）；DATE_WINDOW 锚点 pattern 必须给真实全键 start/end/min/max/minInclusive/maxInclusive（缺键或多余键都拒收，start 与 end 不得为同一字段），语义是 DateDiffDays(end, start) 落窗并带双非空守卫（start 与 end 各一条 is not missing，守卫字段须与窗口字段一致）；适用 FieldEditChecks 页时写簿 documentJson 必须交 fieldLevel 区，preview 与正式写簿同口径，preview 缺区不得当通过；validate_rules 回执 summary.validationStatus=BLOCKED 时禁止自报通过；窗口数值与项目取值一律从本项目证据推导，不写死任何项目数字；目录内真无 ALS 输入时，写簿与应写清单回执 inputExpectation 显式标 COVERAGE_INPUT_EXPECTATION_UNAVAILABLE（未核，不得自报已对照输入核验）；plan 与写簿接受可选 expectedTemporalDigest（=时间分页回执的 temporalDigest）：先校验同源，源已变结构化拒绝；应写清单与写簿（preview 与正式）成功回执都带顶层 temporalSummary（同源识别与未核计数如实投影，不代表验证结论、不并入 manifest；程序未能验证不等于临床错误，候选逐条待核不假签）；无 pattern 的锚点可直接由模型撰写（物化仅覆盖声明了固定模式的锚点）。
- 能力与顺序可自选，但有一条硬约束：写簿与写应写清单之前，必须已完成知识检索并留下检索记录（dm_dvp_write_workbook 与 dm_dvp_coverage_plan 会校验本 Run 的检索记录，没有记录会拒绝）。
- Run 环境纪律：非 Run 环境不得编造 runId，也不得调用仅限 Run 的 dm_dvp_methods（它只按 Run 固定快照返回 ACTIVE 知识，无活库回落）；方法口径改从已授权的 platform_knowledge_search 获取。检索门回执 NOT_APPLICABLE（非 Run）与「已留 ≥1 条检索记录」都只证明检索过程，不代表知识已被采用；知识引用（cite）同样不等于采用；采用以对账与验证回执为准。runId 仅作读取留证登记与本 Run 检索记录比对之用。

## 输入优先级
ALS=字段级主依据；方案=规则语义主依据；aCRF 仅 ALS 缺口时用表单名锚定页区间定点查，不全量读 PDF；空白 CRF 不读；页码不猜。

## fire-when 与结构化逻辑
Logic 列当前可解析语法为 fire when 开头的英文谓词：< > =（含 >= <= != <>）、AND/OR/NOT、is (not) missing、NULL、引号字符串、含空格字段名（现状如实：解析失败的行按 LOGIC_NOT_STRUCTURED 阻断——工具校验现状，不代表该行临床有错；候选逐条待核）；日期窗口/时序/跨字段逻辑保留完整结构化比较（锚点字段、比较对象、边界与上下界），不退化为单字段 is [not] missing。dm_dvp_render_checks 仅配置参考（RENDER_REFERENCE_ONLY）。

## Query Type 枚举（每行必填）
EditChecks 每行 Query Type 必填，严禁留空；取值限 Date | Custom | Missing | Range（以目标模板登记词表为准）——越枚举记 QUERY_TYPE_UNRECOGNIZED 诊断，不猜。Logic 必须保留完整结构化比较（比较符、阈值、上下界、时间窗、AND/OR 分支原样保留），禁止把多条件逻辑简化成单字段 is [not] missing；字段一律写 ALS 精确 OID。

## 规则页阻断红线（preview 与正式写簿同口径）
- Related Field 列保留源规则原始关联字段值；Logic 引用 targetField 以外字段时 relatedFields 必填，否则 RELATED_FIELDS_REQUIRED 阻断；单字段规则不要求 relatedFields。
- 日期窗口/时序/跨字段逻辑必须保留完整结构化比较；无法解析记 LOGIC_NOT_STRUCTURED 阻断。
- ManualReview 以表单主题行为单位：一行对应一个表单主题，正文用编号列出若干原子核查项；listing 级审阅（Raw data / Data listing）与字段级审阅不混写。只收 listing 级审阅：行号 LISTING_<表单或主题缩写>_<序号>、Query Targeted Field 写「表单名 + All field」、Logic 写 Raw data（或 Rawdata）；Visits Applied To 保持 All 或完整适用访视集合，不得无依据收窄；覆盖 ALS/方案全部 ManualReview 主题与条目，不得缩量，不得把 listing 级条目改写成泛化主题、混入多余条件或降级为字段级；无 listing 语义特征的字段级方案条款行按 MANUAL_REVIEW_FIELD_LEVEL_NOT_LISTING 阻断。页码/行数/项目取值一律从本项目证据推导。
- Dynamic Type 限目标模板/适配器词表（Rave 实物 8 枚举含 Subject Status；Subject Status 是合法枚举；Participant Status 等其他 EDC 本地词按适配器映射，写进 Rave Type 列按 DYNAMIC_TYPE_UNRECOGNIZED 阻断）；源动作映射示例：设置受试者状态→Subject Status、新增访视/事件→Add Event；完整口径见种子 dm-dvp.dynamic.type-map。Dynamic 页必须覆盖全部动态类别（Derivation 自动填充/默认值、Dynamic Visit 访视排程、Dynamic Field 显示/联动、Subject Status、Add/Update Event 等目标适配器词表全部 Type），逐类从 ALS/方案/CRF 全量推导并生成规则；不得只写 Dynamic Field，不得缩量。
- 阻断级诊断（RELATED_FIELDS_REQUIRED / LOGIC_NOT_STRUCTURED / DYNAMIC_TYPE_UNRECOGNIZED / MANUAL_REVIEW_FIELD_LEVEL_NOT_LISTING）不是提示：preview 失败不得靠删列、改文本或留空绕过。
- 字段级布尔编码列（Is Required / Query Future Date / Query Non-Conformance）与 Manual Review Query Targeted Field、Dynamic Discrepancy Text Message 必须逐行有真实值；模板/生成页声明该列却整列空时直接 REQUIRED_COLUMN_ALL_EMPTY 拒绝落盘（不消耗写簿配额）。

## 行内变更控制与 EDC 语义
Add/Delete/Update 列形如 Add/V2.0 = 动作/版本。UAT 用例落在 Manual Review for Programming 行内 TEST CASE 区。Form OID / Field OID / Control Type / Data Format 是 Rave 风格系统功能层，跨 EDC 复用按目标系统映射。

${SKILL_BOUNDARY_SECTION}
`;

/** 安全的属性读取：非对象返回 undefined；cordis Proxy 对未声明 inject 的属性会抛错，一律吞掉。 */
function safeField(source: unknown, key: string): unknown {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined;
  try {
    return (source as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** worker 侧绑定 Run 的读取器：只经 ctx.get('clinicalWorkerKnowledge')——get 缺席/抛错=绑定缺席
 *  （undefined，运行时回退知识通道且不虚构身份），不回落裸属性读、不以工具参数顶替身份（r10-I2）。 */
function learningCaseWorkerReader(ctx: Context): Record<string, unknown> | undefined {
  return ctxService(ctx, 'clinicalWorkerKnowledge');
}

function learningCaseRuntimeField(candidates: unknown[], key: 'roleId' | 'roleVersion' | 'runId'): string | undefined {
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const value = safeField(candidate, key);
    if (typeof value === 'string' && value.trim()) return value.trim();
    const nested = safeField(candidate, 'context');
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const inner = safeField(nested, key);
      if (typeof inner === 'string' && inner.trim()) return inner.trim();
    }
  }
  return undefined;
}

/** 运行上下文里的岗位与版本：worker 绑定优先，其次知识通道；不对 cordis 根 ctx 取属性（未 inject 会抛错）。 */
export function resolveLearningCaseRuntime(
  knowledge: unknown,
  ctx: Context,
  worker: Record<string, unknown> | undefined,
): LearningCaseRuntime {
  void ctx;
  const candidates = [worker, knowledge];
  const roleId = learningCaseRuntimeField(candidates, 'roleId');
  const roleVersion = learningCaseRuntimeField(candidates, 'roleVersion');
  const runId = learningCaseRuntimeField([worker, knowledge], 'runId');
  return {
    ...(roleId !== undefined ? { roleId } : {}),
    ...(roleVersion !== undefined ? { roleVersion } : {}),
    ...(runId !== undefined ? { runId } : {}),
  };
}

/** 插件装配选项：formalChain 必须由宿主/测试显式注入才开启正式链（默认关）。 */
export interface DmDvpPluginOptions {
  formalChain?: FormalChainOptions;
}

export function apply(ctx: Context, options: DmDvpPluginOptions = {}): void {
  const formalChain = options.formalChain;
  const knowledge = ctx.clinicalKnowledge;
  const consumer = isClinicalConsumer(knowledge, DVP_PLUGIN_ID);
  const productionCapture = process.env.NODE_ENV === 'production';
  // 读取留证通道是可选依赖：平台控制面在场时上报，缺席时工具照常读取（零判定）。
  // r10-I3（产品/QA 裁决，架构补证 Cordis fiber/service 注入依赖在 scoped fiber）：
  // 服务只经 scoped.get('platformControl') 解析——不传根 ctx、不裸属性读、不做无 get 兼容回落。
  const readReceipts: { sink?: ReadReceiptSink } = {};
  ctx.inject(['platformControl'], (scoped) => {
    readReceipts.sink = receiptSink(scoped);
    scoped.effect(() => () => {
      readReceipts.sink = undefined;
    });
  });
  const report = (input: { runId?: string; tool: string; logicalName: unknown; contentDigest: unknown }): 'QUEUED' | 'UNAVAILABLE' | undefined =>
    reportRead(readReceipts.sink, input);
  // 规则对账上报通道同样是可选依赖：控制面在场时接上，缺席时矩阵照常构建（零判定、不留证门禁）。
  // r10-I3：与读取留证同口径，只经 scoped.get 解析（见上）。
  const ruleUsage: { sink?: RuleUsageSink } = {};
  ctx.inject(['platformControl'], (scoped) => {
    ruleUsage.sink = ruleUsageSink(scoped);
    scoped.effect(() => () => {
      ruleUsage.sink = undefined;
    });
  });
  let seedState: { version: string; result: unknown } | { version: string; error: string } | { version: string; status: 'NOT_APPLICABLE' };
  if (consumer) {
    seedState = { version: DVP_SEED_VERSION, status: 'NOT_APPLICABLE' };
  } else {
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
    try {
      seedState = { version: DVP_SEED_VERSION, result: knowledge.importSeeds(DVP_PLUGIN_ID, DVP_SEED_VERSION, dvpSeeds) };
    } catch (error) {
      seedState = { version: DVP_SEED_VERSION, error: error instanceof Error ? error.message : 'UNKNOWN' };
    }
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
            '要检索的方法主题。可写主题名：template（模板结构/列语义）、firewhen（fire-when 方言）、protocol（方案 PDF 抽取）、uat（用例与 UAT 边界）、cases（用例设计）；也可用自然语言。省略时按已登记主题查询，指定场景族时可跨主题查该族。',
        },
        scenarioFamily: {
          ...string_type,
          enum: [...CARD_SCENARIO_FAMILIES],
          description: '按判定卡场景分类收窄：visit-design（访视）、form-design（表单）、field-design（字段）、rule-design（规则）；也可精确查 visit-applicability 或 date-window。',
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
        return run(async () => {
          const context: { pluginId: string; projectId?: string } = {
            pluginId: DVP_PLUGIN_ID,
            ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
          };
          const resolved = resolveMethodTopic(args.topic);
          // Run 固定快照只含 ACTIVE（架构 D2 / ADR-0005 D5）：请求候选恒为空，只会误导模型以为有候选可参考。
          // 候选评审走授权通道（platform_knowledge_candidates 仅元数据），不进入 Run 检索。
          const scenarioFamily = args.scenarioFamily;
          const options = {
            states: ['ACTIVE'] as Array<'ACTIVE' | 'CANDIDATE'>,
            ...(scenarioFamily && resolved.topic === null ? {} : { topics: resolved.topics }),
            ...(scenarioFamily ? { scenarioFamilies: [scenarioFamily] } : {}),
            limit: 100,
          };
          // 如实告诉模型主题是怎么归类的；归不进去时给出可选的精确主题名，下一轮自然收窄
          const topicInfo = {
            requestedTopic: args.topic ?? null,
            resolvedTopic: resolved.topic,
            topicMatch: resolved.matched,
            validTopics: [...METHOD_TOPICS],
            requestedScenarioFamily: scenarioFamily ?? null,
            validScenarioFamilies: [...CARD_SCENARIO_FAMILIES],
            ...(resolved.topic === null && !scenarioFamily ? { topicNotice: '主题未指定或无法归入既定主题，已检索全部登记主题；可按主题或场景族收窄。' } : {}),
          };
          // H02-05/REG-06：受管消费必须 runId——参数层已 required，执行期再拦一道空白值（框架校验之外的直接调用）。
          const runId = typeof args.runId === 'string' ? args.runId.trim() : '';
          if (!runId) {
            throw new DvpError('KNOWLEDGE_RUN_ID_REQUIRED', 'KNOWLEDGE_RUN_ID_REQUIRED：受管消费必须携带当前 Run 的 runId；本工具不提供活库回落。');
          }
          let found;
          try {
            found = await searchPluginPinned(ctx, context, runId, options);
          } catch (error) {
            // 服务端按 Run 还原固定集合：绑定缺失、上下文不一致等服务语义错误包装成结构化回执；
            // 非服务语义（基础设施）异常原样上抛，保留真实诊断。
            const message = error instanceof Error ? error.message : '';
            if (message.startsWith('KNOWLEDGE_'))
              throw new DvpError(message, `${message}：Run 绑定不可用或上下文不一致。请在 Run 内调用，并使用该 Run 的真实 runId 与一致的项目上下文。`);
            throw error;
          }
          // Phase 0 反馈账（KNOWLEDGE-UPGRADE-PLAN-20261221 ⑥）：业务检索命中 → 每条命中写 RETRIEVED
          // （带真实 runId 审计引用）。写入失败不中断检索主流程，状态/首个错误码放进回执 feedback 字段留痕。
          const feedback = await recordKnowledgeFeedback(ctx, context, runId,
            found.items.map((item) => ({ knowledgeId: item.knowledgeId, revision: item.revision, kind: 'RETRIEVED' as const })));
          return {
            source: 'platform-knowledge',
            retrieval: 'PINNED_SNAPSHOT',
            // 固定集合由服务端按 runId 还原并校验上下文一致（ADR-0005 R-01）：不信任调用方自带快照。
            snapshotSource: 'run_binding',
            seedVersion: DVP_SEED_VERSION,
            ...topicInfo,
            ...found,
            ...summarizeKnowledgeItems(found.items, found.total),
            feedback,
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
      name: 'dm_dvp_materialize_card',
      description:
        '把 Run 内检索到的 DVP 场景判定卡应用于当前项目证据，生成带 anchorRef/evidenceRefs 的候选规则 IR 与 coverage 清单。'
        + '需在 Run 内调用并给出 runId：知识引用必须命中该 Run 固定快照的 ACTIVE 修订（revision+摘要），否则拒绝；'
        + '不接受调用方自报的知识引用作为授权，也不回落活库或文件快照。'
        + '项目值只能来自 evidence；缺证、冲突和排除逐项返回，不猜测、不静默择一。',
      parameters: {
        scenarioFamily: { ...string_type, enum: [...CARD_SCENARIO_FAMILIES], required: true },
        evidenceJson: { ...string_type, required: true, description: '当前项目已授权证据的封闭 JSON：forms/dateWindows/universalRules/artifacts。不得放入知识卡正文或评分母本。' },
        runId: {
          ...string_type,
          required: true,
          description: '当前 Run 的 ID：服务端按它还原该 Run 创建时绑定的知识快照，仅在该固定集合内校验知识引用。',
        },
        projectId: { ...string_type, description: '当前项目 ID（须与 Run 绑定的项目一致；服务端按 runId 校验上下文一致，只能收窄不得跨项目）。' },
        knowledgeRefJson: { ...string_type, description: '可选知识引用 JSON：knowledgeId/revision/contentDigest；必须命中当前 Run 固定快照的 ACTIVE 修订，否则拒绝。' },
        availableArtifactsJson: { ...string_type, description: '可选输入工件类型数组 JSON；省略时取 Run 绑定输入工件清单（服务端），缺少卡所需工件时显式返回 pending。' },
        conflictsJson: { ...string_type, description: '可选冲突卡标识数组 JSON；只披露，不自动解决。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(async () => {
          // 每个可选 JSON 参数只解析一次：避免同一大 payload 被重复 JSON.parse（旧实现 2–4 次/参数），
          // 且解析结果带类型，直接喂给物化函数的封闭输入合同（未知键/形状不符由物化函数 fail-closed）。
          const parseOptional = <T>(value: unknown, label: string): T | undefined => {
            if (value === undefined || value === '') return undefined;
            try { return JSON.parse(String(value)) as T; }
            catch { throw new DvpError(MATERIALIZER_INPUT_INVALID, `${label} 不是合法 JSON`); }
          };
          // H02-05/REG-06：物化不是授权入口——知识引用必须由服务端按 runId 还原的固定快照背书。
          const runId = typeof args.runId === 'string' ? args.runId.trim() : '';
          if (!runId) {
            throw new DvpError('KNOWLEDGE_RUN_ID_REQUIRED', 'KNOWLEDGE_RUN_ID_REQUIRED：受管消费必须携带当前 Run 的 runId；本工具不提供活库回落。');
          }
          const context: { pluginId: string; projectId?: string } = {
            pluginId: DVP_PLUGIN_ID,
            ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
          };
          type MaterializerSnapshotEntry = SnapshotEntry & { cardMeta?: { scenarioFamily: string } };
          const snapshot: MaterializerSnapshotEntry[] = [];
          let boundArtifacts: string[] | undefined;
          let offset = 0;
          try {
            for (;;) {
              const page: {
                items: MaterializerSnapshotEntry[];
                nextOffset: number | null;
                inputManifest?: { digest: string; artifacts: string[] } | null;
              } = await searchPluginPinned(ctx, context, runId, { states: ['ACTIVE'], offset, limit: 100 });
              if (boundArtifacts === undefined && page.inputManifest) {
                boundArtifacts = [...page.inputManifest.artifacts];
              }
              snapshot.push(...page.items);
              if (page.nextOffset === null || snapshot.length >= 2000) break;
              offset = page.nextOffset;
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : '';
            if (message.startsWith('KNOWLEDGE_'))
              throw new DvpError(message, `${message}：Run 绑定不可用或上下文不一致。请在 Run 内调用，并使用该 Run 的真实 runId 与一致的项目上下文。`);
            throw error;
          }
          const knowledgeRef = parseOptional<MaterializeScenarioCardInput['knowledgeRef']>(args.knowledgeRefJson, 'knowledgeRefJson');
          if (knowledgeRef !== undefined) {
            const hit = snapshot.find((entry) => entry.knowledgeId === knowledgeRef.knowledgeId);
            if (!hit) {
              throw new DvpError('KNOWLEDGE_REF_NOT_IN_SNAPSHOT', 'KNOWLEDGE_REF_NOT_IN_SNAPSHOT：知识引用不在当前 Run 的固定快照内，拒绝物化。');
            }
            if (hit.revision !== knowledgeRef.revision || hit.contentDigest !== knowledgeRef.contentDigest) {
              throw new DvpError('KNOWLEDGE_REF_DIGEST_MISMATCH', 'KNOWLEDGE_REF_DIGEST_MISMATCH：知识引用的修订或内容摘要与当前 Run 固定快照不一致，拒绝物化。');
            }
            if (hit.cardMeta?.scenarioFamily !== args.scenarioFamily) {
              throw new DvpError('KNOWLEDGE_REF_SCENARIO_MISMATCH', '已选知识引用未声明适用于当前物化场景。请重新判断适用性，或依据项目证据编制。');
            }
          }
          // Phase 0（KNOWLEDGE-UPGRADE-PLAN-20261221 ⑥）：知识引用按场景强制。默认全部判定卡场景族
          // 都必须携带知识引用（命中 Run 固定快照的校验已在上面执行）；未满足引用返回清晰错误码，
          // 不静默放行。部署可用 DVP_KNOWLEDGE_REF_ENFORCEMENT=off 显式关闭保持兼容；模型不可自行绕过。
          if (knowledgeRef === undefined && knowledgeRefRequired(args.scenarioFamily)) {
            throw new DvpError(
              KNOWLEDGE_REF_REQUIRED,
              `${KNOWLEDGE_REF_REQUIRED}：该场景默认强制知识引用。请先在 Run 内检索并选择命中的判定卡`
              + '（knowledgeId/revision/contentDigest 必须与 Run 固定快照一致）；如确需无引用物化，'
              + '须由部署显式设置 DVP_KNOWLEDGE_REF_ENFORCEMENT=off，模型不得自行绕过。',
            );
          }
          const declaredArtifacts = parseOptional<string[]>(args.availableArtifactsJson, 'availableArtifactsJson');
          const availableArtifacts = boundArtifacts === undefined || !Array.isArray(declaredArtifacts)
            ? declaredArtifacts ?? boundArtifacts
            : declaredArtifacts.filter((artifact) => boundArtifacts.includes(artifact));
          const conflicts = parseOptional<string[]>(args.conflictsJson, 'conflictsJson');
          const card = materializeScenarioCard({
            scenarioFamily: args.scenarioFamily,
            evidence: parseOptional(args.evidenceJson, 'evidenceJson'),
            ...(knowledgeRef !== undefined ? { knowledgeRef } : {}),
            ...(availableArtifacts !== undefined ? { availableArtifacts } : {}),
            ...(conflicts !== undefined ? { conflicts } : {}),
          });
          // Phase 0 反馈账：知识引用被采纳（物化成功）→ 写 USED（带真实 runId）。失败不中断，回执留痕。
          const feedback = knowledgeRef !== undefined
            ? await recordKnowledgeFeedback(ctx, context, runId,
                [{ knowledgeId: knowledgeRef.knowledgeId, revision: knowledgeRef.revision, kind: 'USED' }])
            : undefined;
          return { ...card, ...(feedback !== undefined ? { feedback } : {}) };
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
        return run(async () => {
          const context: { pluginId: string; projectId?: string } = {
            pluginId: DVP_PLUGIN_ID,
            ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
          };
          // 全量取 Run 固定快照（服务端单页上限 100，按 nextOffset 翻页；上限 2000 条防御性截断）。
          // H02-05/REG-06：受管消费必须 runId——参数层已 required，执行期再拦一道空白值。
          const runId = typeof args.runId === 'string' ? args.runId.trim() : '';
          if (!runId) {
            throw new DvpError('KNOWLEDGE_RUN_ID_REQUIRED', 'KNOWLEDGE_RUN_ID_REQUIRED：受管消费必须携带当前 Run 的 runId；本工具不提供活库回落。');
          }
          const snapshot: SnapshotEntry[] = [];
          let offset = 0;
          for (;;) {
            let page: { items: Array<{ knowledgeId: string; revision: number; contentDigest: string }>; nextOffset: number | null };
            try {
              page = await searchPluginPinned(ctx, context, runId, { states: ['ACTIVE'], offset, limit: 100 });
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
          const matrix = buildReconciliationMatrix({ runId, snapshot, claims });
          // 上报规则采用账：鸭子类型通道（方法存在才调）；失败吞掉，telemetry 如实回报，矩阵照常返回。
          let telemetry: 'QUEUED' | 'UNAVAILABLE' = 'UNAVAILABLE';
          const sink = ruleUsage.sink;
          if (sink) {
            try {
              const receipt = sink.recordRunRuleUsage({
                runId,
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
            runId,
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
      name: COMPARE_ROUND_TOOL_NAME,
      description:
        '对比已交付人工 DVP（baselinePath）与本轮生成件（generatedPath），产出平台沉淀契约差异集 manifest'
        + '（round-<roundId>-diff.json / capture.json / rules.ndjson）、逐条归因模板（attribution.template.json）、'
        + '完整对照差异 Excel 与六项整体指标。baselinePath 与 generatedPath 必须是真实 .xlsx 文件；'
        + 'generatedPath 与 outDir 的绝对路径必须位于当前工作目录或其子目录内；outDir 不存在则创建。',
      parameters: {
        roundId: { ...string_type, required: true, description: '轮次 ID（如 R1）。' },
        runId: { ...string_type, required: true, description: '本轮 Run ID。' },
        baselinePath: { ...string_type, required: true, description: '已交付人工 DVP 的 .xlsx 文件路径（必须真实存在）。' },
        generatedPath: { ...string_type, required: true, description: '本轮生成件 .xlsx 文件路径（必须真实存在且位于当前工作目录或其子目录内）。' },
        outDir: { ...string_type, required: true, description: '产物输出目录（必须位于当前工作目录或其子目录内；不存在则创建）。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() => executeCompareRoundTool(args));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: ATTRIBUTE_ROUND_TOOL_NAME,
      description:
        '对一轮对照差异按选择器分组归因（三分账）：读取 round-<roundId>-attribution.template.json / diff.json / rules.ndjson，'
        + '用少量 groups 规则覆盖全部差异条目，不要逐条枚举 id；工具按 groups 顺序机械展开到每条差异，'
        + '第一条命中的组决定类别，未命中任何组的条目记为 unclassified（理由「未归因」）。'
        + 'selector 可按 page（页/sheet）、dimension（差异/规则类型）、side（baseline/generated）与 '
        + 'textIncludes/textExcludes（对规则文本做子串匹配，全部包含/全部不包含才命中）分组。'
        + '每组至少命中 1 条，否则报 ATTRIBUTION_GROUP_EMPTY；class=t2 仅用于跨项目通用模式，其组 reason 去空白后不少于 20 字符，'
        + '否则报 ATTRIBUTION_REASON_SHORT。同一 pairId 的两侧必须同属一个 class。'
        + '兼容旧 attribution=[{ids, class, reason}]，与 groups 同时给出时旧 attribution 的条目优先。'
        + '返回各类别条数、unclassified 条数、每组命中数与最多 5 条样本（pairId + 规则文本截断 80 字）供核对；'
        + '可多次调用迭代调整分组，最后一次调用的产物生效。'
        + '写出 round-<roundId>-attribution.json；当 t2 条目数大于 0 时另生成只含 T2 的子差异集'
        + '（round-<roundId>-diff.t2.json 与 round-<roundId>-rules.t2.ndjson）并自检差异集不变量。',
      parameters: {
        roundId: { ...string_type, required: true, description: '轮次 ID（与对照产出的 roundId 一致）。' },
        runId: { ...string_type, required: true, description: '本轮 Run ID。' },
        directory: { ...string_type, required: true, description: '工作目录绝对路径；对照产物必须落在该目录内。' },
        groups: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              selector: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  page: { type: 'string' },
                  dimension: { type: 'string' },
                  side: { type: 'string', enum: ['baseline', 'generated'] },
                  textIncludes: { type: 'array', items: { type: 'string' } },
                  textExcludes: { type: 'array', items: { type: 'string' } },
                },
              },
              class: { type: 'string', enum: ['t1', 't2', 't3', 'templateDrift', 'pluginDefect', 'unclassified'] },
              reason: { type: 'string' },
            },
          },
          description: '分组归因规则（推荐）：每项 {selector, class, reason}；按顺序匹配，未命中任何组的条目记为 unclassified。groups 与 attribution 至少给一个。',
        },
        attribution: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ids: { type: 'array', items: { type: 'string' } },
              class: { type: 'string', enum: ['t1', 't2', 't3', 'templateDrift', 'pluginDefect', 'unclassified'] },
              reason: { type: 'string' },
            },
          },
          description: '旧逐条归因分组（向后兼容）：每项 {ids, class, reason}；仅给 attribution 时 ids 必须恰好覆盖模板条目一次；与 groups 同给时其条目优先。',
        },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() => executeAttributeRoundTool(args, async (verificationBase, manifestPath, expectedBaselineSha256) => {
          await validateDiffEvidence(
            verificationBase,
            manifestPath,
            (declared) => declared === expectedBaselineSha256.toLowerCase(),
            { allowExternalArtifacts: true },
          );
        }));
      },
    }),
  );
  if (!consumer) {
    ctx.tools.register(
      defineTool({
        name: 'dm_dvp_knowledge_capture',
        description:
          '把学习个案（PENDING）提炼的 DVP 方法沉淀为 CANDIDATE 知识（ADR-0005 D3：只能从 PENDING 个案提案）。'
          + 'sourceCaseId 可选：给了必须是 PENDING 个案 ID（platform_knowledge_learning_cases 列出）；不给时由本工具按差异清单的来源运行新开个案；同一幂等键重复提交幂等返回。'
          + '必带 directory+diffManifestPath=本轮差异集 manifest（dvp-round-comparison 产出的 dvp-round-diff）：'
          + '沉淀的唯一合法输入是对比出的差异归因——没有差异集不许沉淀（无差异时显式拒绝），差异归因合计必须等于差异总数。'
          + '抽象只接受安全六字段（applicability/method/validationStrategy/limitations/syntheticCases/version）：正文去项目化，'
          + '禁止项目正文、本机路径、联系方式、证件号、工具输出原文与项目代号——平台卫生检查拒绝时只回报类别计数。'
          + 'title 与 topics 均必填：title 为 1–200 字符内容化标题，topics 为非空 facet 数组，缺一即形状错。'
          + '写入后候选止于 CANDIDATE，激活另需独立合成验证或操作者证据验收；来源个案推进到 PROPOSED。',
        parameters: {
          sourceCaseId: {
            ...string_type,
            description: '可选：来源学习个案 ID（必须处于 PENDING；已提案个案的同键重放返回原回执，其余显式冲突）；不给时由本工具按差异清单的来源运行新开个案。',
          },
          projectId: {
            ...string_type,
            required: true,
            description: '平台项目 UUID（learning/cases/open 或 platform_knowledge_learning_cases 里的项目标识；不是项目名/代号）。不可见或不存在时统一返回 LEARNING_CASE_NOT_FOUND，不枚举其他项目。',
          },
          directory: {
            ...string_type,
            required: true,
            description: '工作目录绝对路径（与写簿工具同义）；差异集 manifest 必须落在此目录内。',
          },
          diffManifestPath: {
            ...string_type,
            required: true,
            description: '本轮差异集 manifest 路径（相对 directory）：dvp-round-comparison.mjs 产出的 dvp-round-diff JSON。缺失/形状不符/差异为 0/attribution 与差异合计不符/非全 T2 批次均拒绝。',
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
          title: {
            ...string_type,
            required: true,
            description: '必填：1–200 字符的内容化标题（去项目化）。审核面只凭标题/主题区分候选，不得留空或复用模板标题 Safe abstraction <version>。',
          },
          topics: {
            type: 'array',
            items: { type: 'string' },
            required: true,
            description: '必填 facet topics（封闭词形，去重）：只有平台已安装目录检查器核准的 (抽象, topics) 对才生效，未核准整条拒绝（KNOWLEDGE_SAFETY_REJECTED）。空数组按形状错拒绝。',
          },
          cardMeta: {
            type: 'object',
            additionalProperties: true,
            description: '可选判定卡元数据（封闭五键 scenarioFamily/appliesTo/evidenceSlots/triage/conflictsWith）：封闭键校验在平台服务层执行，不合规整条拒绝（KNOWLEDGE_CARD_META_INVALID）；候选激活后才可被场景/主题排序寻址。',
          },
          roleId: {
            ...string_type,
            description: '可选：处理岗位 ID（带入平台安全捕获 context，不进入抽象正文）。',
          },
          scenario: {
            ...string_type,
            description: '可选：场景标识（带入平台安全捕获 context，不进入抽象正文）。',
          },
        },
        output,
        async execute(args, exec) {
          exec.signal.throwIfAborted();
          // 原生 ToolExecution 没有企业主体与项目委托，拒绝从模型参数拼接租户。
          if (productionCapture) return { ok: false, code: 'KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED',
            detail: '请通过企业网关认证并授权后提交 POST /learning/capture-safe。' };
          return run(async () => {
            // CR-01：沉淀是写入类入口，与读工具同口径先过工作区白名单；DIRECTORY_NOT_ALLOWED
            // 不得被下方 DIRECTORY_NOT_FOUND 兜底掩盖，故在 try 之外先校验。
            const allowedRoot = assertWorkspaceRoot(args.directory);
            // 缺陷 g：差异集校验先于一切——沉淀的唯一合法输入是对比出的差异。
            let base: string;
            try {
              base = resolveWithinDirectory(allowedRoot, '.', 'DIRECTORY_NOT_FOUND');
            } catch {
              throw new DvpError('DIRECTORY_NOT_FOUND', `工作目录不存在：${args.directory}`);
            }
            // 基线只认平台模板注册表里的已交付母本（任一已注册版本）；按摘要读取返回形状
            // 为 /templates/by-sha 的 { template: { pluginId, version, sha256, ..., assetBase64? } | null }。
            // 必须含模板正文且声明 sha256 与基线一致才算通过；形状不对/查不到/无方法一律拒绝，不回退最新版。
            const knowledgeWithTemplateBySha = knowledge as unknown as {
              templateBySha?: (input: { pluginId: string; sha256: string; includeAsset?: boolean }) => unknown;
            };
            const templateBySha = knowledgeWithTemplateBySha.templateBySha;
            if (typeof templateBySha !== 'function') {
              throw new DvpError('DIFF_BASELINE_UNVERIFIABLE', '知识通道未提供模板注册表按摘要读取（templateBySha），无法核验对比基线=已交付 DVP；拒绝沉淀。');
            }
            const verifyBaseline: BaselineShaVerifier = async (declared) => {
              let response: unknown;
              try {
                response = await Promise.resolve(templateBySha.call(knowledge, {
                  pluginId: DVP_PLUGIN_ID,
                  sha256: declared,
                  includeAsset: true,
                }));
              } catch {
                return false;
              }
              if (!response || typeof response !== 'object' || Array.isArray(response)) return false;
              if (!Object.prototype.hasOwnProperty.call(response, 'template')) return false;
              const template = (response as { template?: unknown }).template;
              if (!template || typeof template !== 'object' || Array.isArray(template)) return false;
              const record = template as Record<string, unknown>;
              const declaredSha = declared.toLowerCase();
              const templateSha = typeof record.sha256 === 'string' ? record.sha256.trim().toLowerCase() : '';
              if (!templateSha || templateSha !== declaredSha) return false;
              const assetBase64 = typeof record.assetBase64 === 'string' ? record.assetBase64.trim() : '';
              if (!assetBase64) return false;
              return Buffer.from(assetBase64, 'base64').length > 0;
            };
            const diff = await validateDiffEvidence(base, args.diffManifestPath, verifyBaseline, { allowExternalArtifacts: true });
            const input = safeCaptureInput(args);
            const referenceTexts = reasoningReferenceTexts(base, diff.roundId);
            const reasoning = await validateRoleReasoning({
              applicability: input.abstraction.applicability,
              method: input.abstraction.method,
              validationStrategy: input.abstraction.validationStrategy,
              limitations: input.abstraction.limitations,
            }, { referenceTexts });
            if (!reasoning.ok) {
              const first = reasoning.issues[0];
              const issues = reasoning.issues.map((issue) => `${issue.code}@${issue.field}`).join(', ');
              throw new DvpError(
                first?.code ?? 'KNOWLEDGE_REASONING_REJECTED',
                `${first?.detail ?? '角色推理校验未通过'}；全部问题：${issues}`,
              );
            }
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
            const worker = learningCaseWorkerReader(ctx);
            const runtime = resolveLearningCaseRuntime(knowledge, ctx, worker);
            const roleId = runtime.roleId ?? args.roleId;
            const roleVersion = runtime.roleVersion;
            let sourceCaseId = typeof args.sourceCaseId === 'string' && args.sourceCaseId.trim() ? args.sourceCaseId : undefined;
            let caseOpened = false;
            if (!sourceCaseId) {
              // 未给来源个案时由工具按差异清单的来源运行新开个案：沉淀校验要求 sourceEvent.runId === 差异清单 runId。
              const opened = await openFreshCase(
                buildFreshCaseRequest({
                  projectId: args.projectId,
                  roleId: roleId ?? 'clinical.dm-programmer',
                  scenario: args.scenario ?? 'dvp.distill',
                  ...(roleVersion ? { roleVersion } : {}),
                  witnessRunId: diff.runId,
                  captureRunId: runtime.runId ?? diff.runId,
                }),
                knowledge as unknown as LearningCaseKnowledge,
                worker as unknown as LearningCaseKnowledge | undefined,
              );
              sourceCaseId = opened.caseId as string;
              caseOpened = true;
            }
            const captureContext: { pluginId: string; projectId: string; roleId?: string; scenario?: string; roleVersion?: string } = {
              pluginId: DVP_PLUGIN_ID,
              projectId: args.projectId,
              ...(roleId !== undefined ? { roleId } : {}),
              ...(args.scenario !== undefined ? { scenario: args.scenario } : {}),
              ...(roleVersion !== undefined ? { roleVersion } : {}),
            };
            let result: ReturnType<typeof knowledge.captureSafeAbstract>;
            try {
              result = knowledge.captureSafeAbstract(
                captureContext,
                { ...input, sourceCaseId },
                undefined, diff.runId,
              );
            } catch (error) {
              // 不区分不存在与不可见。不回显输入，也不通过诊断旁路枚举其他项目。
              if (error instanceof Error && error.message === 'LEARNING_CASE_NOT_FOUND') {
                throw new DvpError(
                  'LEARNING_CASE_NOT_FOUND',
                  '个案不存在或不可见。请核对当前授权项目 UUID 和本轮 PENDING 个案引用。尚无个案时请通过受控 /learning/cases/open 入口申请。',
                );
              }
              throw error;
            }
            return {
              ...result,
              ...(caseOpened ? { caseId: sourceCaseId, caseOpened: true } : {}),
              diffEvidence: { roundId: diff.roundId, runId: diff.runId, sha256: diff.sha256, differingTotal: diff.differingTotal, attribution: diff.attribution },
              hygiene: { hits: hygiene.hits },
            };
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
        name: LEARNING_CASE_TOOL_NAME,
        description:
          '查询本插件在当前项目的学习个案，供学习类 Run 找到待处理（PENDING）或已提案（PROPOSED）个案作为沉淀来源。'
          + '按 projectId 查询，可选 runId 只取来源事件 runId 相同的个案；返回最新一条 {caseId, status, roleId, scenario, createdAt, sourceRunId}。'
          + '传 fresh:true 时经知识访问层 learningCaseOpen 新开一个 PENDING 个案并返回其 caseId，供每个供稿角色在每条沉淀前取得新的 sourceCaseId'
          + '（来源事件带 clinical 语义：roleId=本角色、scenario=dvp.distill、roleVersion 取运行上下文；hypothesisKey=PENDING_ANALYSIS）。',
        parameters: {
          projectId: { ...string_type, required: true, description: '平台项目 UUID（与学习个案所属项目一致）。' },
          runId: { ...string_type, description: '可选：只取 sourceEvent.runId 相同的个案；fresh 时作为来源事件 runId 的一部分。' },
          status: {
            ...string_type,
            enum: ['PENDING', 'PROPOSED'],
            description: '个案状态，缺省 PENDING；fresh=true 时不使用。',
          },
          fresh: { type: 'boolean', description: '可选：true 时新开一个 PENDING 个案并返回其 caseId（不返回旧个案）；缺省 false 行为不变。' },
          roleId: { ...string_type, description: '可选：本角色 ID（fresh 时写入 clinical 语义，缺省取运行上下文或 clinical.dm-programmer）。' },
          roleVersion: { ...string_type, description: '可选：角色版本（fresh 时写入 clinical 语义；缺省取运行上下文）。' },
        },
        output,
        async execute(args, exec) {
          exec.signal.throwIfAborted();
          const worker = learningCaseWorkerReader(ctx);
          const runtime = resolveLearningCaseRuntime(knowledge, ctx, worker);
          return run(() => executeLearningCaseTool(args, knowledge as unknown as LearningCaseKnowledge, {
            runtime,
            ...(worker ? { fallback: worker as LearningCaseKnowledge } : {}),
          }));
        },
      }),
    );
  }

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
          countingSpec: 'docs/DVP-RULE-COUNTING-SPEC.md',
          boundaries: presenceNotices(),
          knowledge: { pluginId: DVP_PLUGIN_ID, seedVersion: seedState.version, topics: [...METHOD_TOPICS], seedState },
          templateRegistry: (() => {
            try {
              if (consumer || typeof knowledge.templateLatest !== 'function') return { state: 'UNAVAILABLE' };
              const latest = knowledge.templateLatest({ pluginId: DVP_PLUGIN_ID });
              return latest
                ? {
                  state: 'READY',
                  version: latest.version,
                  sha256: latest.sha256,
                  pinnedVersion: latest.pinnedVersion,
                  ...(latest.sourceProject !== undefined ? { sourceProject: latest.sourceProject } : {}),
                }
                : { state: 'EMPTY', hint: '先经控制面 /templates/register 注册母本，或生成时显式传 template.templatePath（注册表为空时无母本可用；母本可用后禁止 useRegistry=false 退回骨架）' };
            } catch (error) {
              return { state: 'UNAVAILABLE', error: error instanceof Error ? error.message : 'UNKNOWN' };
            }
          })(),
          discipline: '全部生成物为候选（CANDIDATE）；不伪报验证结果；UAT 用例由项目团队在行内留档执行。沉淀必须引用本轮差异集（对比先于沉淀）；写簿建议携带 coverage 应写清单（锚点覆盖率是评判标准）。',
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
            'dm_dvp_coverage_plan',
            'dm_dvp_methods',
            'dm_dvp_reconcile',
            'dm_dvp_materialize_card',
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
        // P-01：directory 由模型给出，逐次校验部署白名单（DM_WORKSPACE_ROOTS），无白名单默认拒。
        const result = await run(() => overviewDvpWorkbook(assertWorkspaceRoot(args.directory), args.workbookPath, exec.signal));
        const readReceipt = report({
          runId: args.runId,
          tool: 'dm_dvp_overview',
          logicalName: args.workbookPath,
          contentDigest: (result as { sha256?: unknown }).sha256,
        });
        // r10-I3：留证非门禁；只有通道缺席/失败才显式提示 UNAVAILABLE，成功与未请求留证不添字段。
        return { ...result, ...(readReceipt === 'UNAVAILABLE' ? { readReceipt } : {}) };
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
        const readReceipt = report({
          runId: args.runId,
          tool: 'dm_dvp_parse_workbook',
          logicalName: args.workbookPath,
          contentDigest: (result as { document?: { sha256?: unknown } }).document?.sha256,
        });
        // r10-I3：留证非门禁；只有通道缺席/失败才显式提示 UNAVAILABLE，成功与未请求留证不添字段。
        return { ...result, ...(readReceipt === 'UNAVAILABLE' ? { readReceipt } : {}) };
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_validate_rules',
      description:
        '校验规则数组（dm_dvp_parse_workbook 输出的 crossField 或其子集，JSON 字符串）：完整性诊断 + fire-when 结构化解析。只报诊断，不改语义，不伪报通过。回执 summary.validationStatus 是机判状态（仅规则层结论，不叫 pass）：BLOCKED 表示存在阻断级诊断，必须先修复，禁止自报通过；NO_BLOCKING_ISSUES 仅表示本批规则无阻断，不代表写簿放行或覆盖完成。',
      parameters: {
        rulesJson: { ...string_type, required: true, description: '规则数组或 {crossField:[...]} 的 JSON 字符串。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() => {
          const rules = parseRulesJson(args.rulesJson);
          const enriched = rules.map(withLogicParse);
          const blocking = enriched.filter((r) => r.issues.some(isBlockingIssue)).length;
          return {
summary: {
rules: enriched.length,
withIssues: enriched.filter((r) => r.issues.length || (r.logicParse?.diagnostics.length ?? 0)).length,
blocking,
validationStatus: ruleValidationStatus(blocking),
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
        // P-01：directory 逐次校验部署白名单（DM_WORKSPACE_ROOTS），无白名单默认拒。
        const result = await run(() =>
          readProtocol(assertWorkspaceRoot(args.directory), args.protocolPath, {
            ...(args.startPage !== undefined ? { startPage: args.startPage } : {}),
            ...(args.endPage !== undefined ? { endPage: args.endPage } : {}),
          }),
        );
        const readReceipt = report({
          runId: args.runId,
          tool: 'dm_dvp_read_protocol',
          logicalName: args.protocolPath,
          contentDigest: (result as { sha256?: unknown }).sha256,
        });
        // r10-I3：留证非门禁；只有通道缺席/失败才显式提示 UNAVAILABLE，成功与未请求留证不添字段。
        return { ...result, ...(readReceipt === 'UNAVAILABLE' ? { readReceipt } : {}) };
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_scan',
      description:
        '列出工作目录内的输入文件并给出输入优先级清单 inputPlan（ALS=字段级规则主依据 priority 1；方案 PDF=规则语义主依据 1；其他工作簿（含文件名带 DVP 的交付件，仅作参考不作生成模板）2；aCRF=on-demand 仅 ALS 缺口时定点查页；空白 CRF=不读）。'
        + '只看存在与属性，不读内容：方案 PDF（protocol）、可读工作簿 .xlsx/.xlsm（workbook）、旧版或二进制工作簿 .xls/.xlsb 等（unsupportedWorkbook，需另存为 .xlsx 才能读取）；其他类型按扩展名计数。'
        + '不跟随符号链接，跳过点开头的目录与 node_modules。recursive=false 或 maxDepth=0 只看顶层；相关文件超过 500 个时截断并在 notices 标明。'
        + 'includeAlsSummary=true 时额外对 ALS 工作簿（最多 2 个）读取 sheet 清单与前 2 行表头（列名线索），仍是小窗口读取、不全量啃表。'
        + '给 temporalOffset（含 0）时改为只返回 ALS 时间/访视规则同源分页投影 temporalPage（识别与未核计数，非验证结论；续页带上一页 temporalDigest，源已变拒绝；不合并目录文件清单）。',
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
        temporalOffset: { type: 'number', description: '可选：时间/访视规则分页偏移（助手用途，非必经流程）。显式给出（含 0）时本工具只返回 temporalPage 分页投影，不返回目录清单；续页用上一页回执 nextOffset。' },
        expectedTemporalDigest: { ...string_type, description: '可选：上一页 temporalPage 回执的 temporalDigest（同源摘要）；与 temporalOffset 同给，源已变结构化拒绝。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        // r10-I4I：显式 temporalOffset（含 0）走受限 workspace 根 derive，直接返回 temporalPage 顶层
        // 分页投影——不合并大文件列表；孤立 digest（缺 offset）结构化拒绝；缺省路径零变化。
        if (args.temporalOffset !== undefined || args.expectedTemporalDigest !== undefined) {
          assertTemporalScanArgs(args);
          const root = assertWorkspaceRoot(args.directory);
          return run(async () => temporalPage(await deriveAlsInputExpectation(root), args.temporalOffset, args.expectedTemporalDigest));
        }
        // P-01：directory 逐次校验部署白名单（DM_WORKSPACE_ROOTS），无白名单默认拒。
        return run(() => scanInputs(assertWorkspaceRoot(args.directory), {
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
            // P-01：directory 逐次校验部署白名单（DM_WORKSPACE_ROOTS），无白名单默认拒。
            return readInputWorkbook(assertWorkspaceRoot(args.directory), args.workbookPath, args.sheetId, undefined, exec.signal);
          }
          if (args.startRow === undefined || args.endRow === undefined) {
            throw new DvpError('WINDOW_INCOMPLETE', 'startRow 与 endRow 须同时给出');
          }
          // 窗口值校验与 readInputWorkbook（inputs.ts）同口径，保持 WINDOW_INVALID 优先于目录边界拒绝。
          if (!Number.isSafeInteger(args.startRow) || !Number.isSafeInteger(args.endRow)
            || args.startRow < 1 || args.endRow < args.startRow) {
            throw new DvpError('WINDOW_INVALID', 'startRow / endRow 须为 ≥1 的整数且 endRow ≥ startRow');
          }
          return readInputWorkbook(assertWorkspaceRoot(args.directory), args.workbookPath, args.sheetId, {
            startRow: args.startRow,
            endRow: args.endRow,
          }, exec.signal);
        });
        const readReceipt = report({
          runId: args.runId,
          tool: 'dm_dvp_read_workbook',
          logicalName: args.workbookPath,
          contentDigest: (result as { sha256?: unknown }).sha256,
        });
        // r10-I3：留证非门禁；只有通道缺席/失败才显式提示 UNAVAILABLE，成功与未请求留证不添字段。
        return { ...result, ...(readReceipt === 'UNAVAILABLE' ? { readReceipt } : {}) };
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_write_workbook',
      description:
        '把规则 IR 写出为公司模板结构的 DVP 草稿工作簿（默认 8 sheet：Cover/Approval 脚手架 + Version History + Edit Checks + Field Level + Manual Review×2 + Dynamic；template 可按实物差量配置 sheet 集与列；提供 template.templatePath 时改为母本移植——生成数据行落进公司实物母本，治理页/列宽/样式/页可见性逐字节保留，回执逐页回报移植状态）。一次写、写后不改：同一工作区只允许一次成功写簿，第二次调用（含 overwrite:true）返回 WRITE_ONCE_VIOLATION。各内容区可为内联数组或文件引用（NDJSON/JSON 数组，路径相对 directory 且不得越界）——千级规则的全量物化走 bulk 引用，模型只产映射不逐条内联。生成物为候选（CANDIDATE）；TEST CASE/DM/DBD Comments 永远留空；辅助 sheet 不生成。outputPath 必须在 directory 内，默认拒绝覆盖。',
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
            '区值三类写法：① 内联数组；② 文件引用字符串（相对 directory 的 NDJSON——每行一个 JSON 对象、空行跳过——或 JSON 数组文件，≤8MB，必须落在 directory 内，越界/缺文件/坏行按 BULK_REF_OUTSIDE_DIRECTORY/BULK_FILE_NOT_FOUND/BULK_FILE_BAD_LINE:<行号> 拒绝；成功后在结果 notices 回报 BULK_SOURCE:<区>=<相对路径>(<n> rows)）；③ 多文件合并引用对象 {files:["相对路径1.ndjson","相对路径2.ndjson",...]}——顺序拼接成一个区（R14 全量合并分窗窗口），每个文件按 ② 同款约束（相对 directory、不得越界、各 ≤8MB，坏行按 BULK_FILE_BAD_LINE:<文件>:<行号> 逐文件定位，缺文件按 BULK_FILE_NOT_FOUND:<文件>），notices 逐文件回报 BULK_SOURCE。千级规则一律走 ②/③，交付前用 ③ 把全部分窗文件合并写入。',
            'template（可选，模板差量配置）：{governanceOrder?: "cover-first"|"approval-first"（默认 cover-first；实物 V6.0 为 approval-first）, editChecksQueryType?: boolean（默认 true；V6.0 实物无 Query Type 列设 false）, fieldLevelSheetName?: string（默认 "Edit Checks(Field Level)"；V6.0 实物为 "Edit Checks Rave"，≤31 字符且不含 []:*?/\\）, dynamicSheetName?: string（默认 "Dynamic"；个别实物为 "Dynamics"，限制同上）, includeProgramming?: boolean（默认 true；V6.0 无 Programming 页设 false）, includeSubjectStatus?: boolean, includeMatrix?: boolean（默认 false；对应区有行时自动生成该页）, templatePath?: string（母本移植：公司实物 DVP 母本 xlsx 路径，相对 directory 且不得越界；设置后生成数据行落进母本对应页——治理页/样式/页可见性逐字节保留、数据行逐格沿用母本 s= 样式只换值；缺省映射 Version History/Edit Checks/字段级页/Manual Review/Dynamic 五页——字段级母本页按母本实际页名自动识别（Edit Checks Rave 或 Field Edit Checks），生成页名取 fieldLevelSheetName ?? "Edit Checks(Field Level)"，不把合法母本页判成缺页；可用 templateMapping 覆盖：[{templateSheet, generatedSheet, map?, headerRows?, maxCols?}]，map 为 {生成列下标: 母本列下标}，省略 map 按表头语义自动对齐。硬约束（R8）：generatedSheet 必须等于实际生成页名（字段级页即 fieldLevelSheetName；母本页与生成页同名时应自映射，如 Edit Checks Rave→Edit Checks Rave，不得写成 Field Edit Checks）；映射冲突/缺失生成页/列角色错位（Query Nok/Discrepancy Text/Related Fields/字段级布尔列）直接阻断 TEMPLATE_MAPPING_INVALID/CONFLICT；母本为 10 列 ALS 字段级布局时须设 fieldLevelLayout:"als"。母本治理页不在映射内会逐字节保留并回报 UNMAPPED_GENERATED_SHEET）, useRegistry?: boolean（默认 true：templatePath 缺省时自动解析平台模板注册表最新版母本做移植——内置模板自行跟随最新；注册表为空显式报错。注册表能解析到母本时显式 false 被拒绝（TEMPLATE_REGISTRY_REQUIRED）——母本可用必须走母本移植，不得退回无母本骨架；仅注册表为空/通道未注入时才允许骨架路径）}。旋钮中性只约束工具不替调用方判断：调用方（模型）须在汇报中逐项说明各旋钮最终取值与依据（识别到的实物形态，或「未识别，用默认」），不得静默套默认。',
            'coverage（锚点对账门禁；工作目录存在 ALS 输入时【必填】——缺失一律拒绝写簿 COVERAGE_PLAN_REQUIRED，不再按聚合行数放行）：应写清单对象或文件引用字符串（相对 directory，dm_dvp_coverage_plan 可校验/写出）。结构 {schemaVersion:1, kind:"dvp-coverage-manifest", roundId?, anchors:[{anchorId, page: EditChecks|FieldEditChecks|ManualReview|Dynamic, source: ALS|PROTOCOL|FORM_VISIT|UNIVERSAL, ref, title, pattern?:{kind: MISSING_REQUIRED|DATE_ORDER|FUTURE_DATE|RANGE_NUMERIC, field, secondField?, operator?, min?, max?}}]}（封闭形状：anchorFiles 等未识别键按 COVERAGE_MANIFEST_INVALID 拒绝）。写盘前强制对账：某页 已写/锚点 <95% 缩水或 >150% 过量、锚外写 uncovered>0、重复 anchorRef/id 一律拒绝写盘（COVERAGE_GUARDRAIL_FAIL）；按工作目录 ALS 独立计数校验：FieldEditChecks 锚点对 active 字段、EditChecks+ManualReview+Dynamic 合计对 active 检查+派生且三页各自锚点须为正、单页不超过规则预期×1.5，缩水拒绝（COVERAGE_INPUT_UNDERCOVERAGE）；source:"ALS" 锚点 ref 必须命中 ALS active 真实 id（字段 formOid.fieldOid；检查 checkName；派生 derivationName），未知 ref 拒绝（COVERAGE_ANCHOR_REF_UNKNOWN）——先修正清单再写。每行规则必须带 anchorRef=对应锚点 anchorId，或 id 等于锚点 ref，否则按锚外写 COVERAGE_UNCOVERED_ROWS 拒写（各规则区行均接受 anchorRef 键）。目录内无可用 ALS 输入时，回执 inputExpectation 标 COVERAGE_INPUT_EXPECTATION_UNAVAILABLE（未核，不视为已对照真实输入核验）。',
            'crossField 行：{id, formName, targetField, relatedFields?, queryType, discrepancyText, logic, visits?, changeMark?}（Logic 须为结构化 fire-when，freeform 按 LOGIC_NOT_STRUCTURED 阻断；逻辑引用 targetField 以外字段时 relatedFields 必填，否则 RELATED_FIELDS_REQUIRED 阻断；preview 与正式写簿同口径）；',
            'fieldLevel 行：{formOid, formName, fieldOid, preText?, controlType?, dataFormat?, isLog, isRequired, queryFutureDate, queryNonConformance, changeMark?}（布尔接受 true/false；isRequired/queryFutureDate/queryNonConformance 必须逐行落 TRUE/FALSE——模板或生成页该列整列为空时写簿拒绝 REQUIRED_COLUMN_ALL_EMPTY；母本损坏表头如 Query Nok;...(True / False) 由写簿按布尔列同下标回收映射）；',
            'manualReview / manualReviewProgramming 行：{id, formName, relatedFields, reportDescription, discrepancyText?, logic?, visits?, programming?:{assign?, columnHeading?}}（relatedFields=Query Targeted Field，必填；整列为空时母本移植写簿拒绝落盘 REQUIRED_COLUMN_ALL_EMPTY；TEST CASE/DM/DBD 三列恒空）；manualReview 页只收 listing 级审阅行：编号用 LISTING_* 形式、Query Targeted Field 写「表单名 + All field」、Logic 写 Raw data/Rawdata；无 listing 语义特征的字段级方案条款行（MR-001/单字段点号引用/方案§条款）按 MANUAL_REVIEW_FIELD_LEVEL_NOT_LISTING 阻断；',
            'dynamic 行：{id, formName, fieldName, type, discrepancyText, visits?, condition?}（discrepancyText=Discrepancy Text Message，必填；整列为空时母本移植写簿拒绝落盘 REQUIRED_COLUMN_ALL_EMPTY），type 限 Rave 模板实物 8 枚举 Dynamic Field/Dynamic Search list/Dynamic Page/Derivation/Dynamic Visit/Subject Status/Dynamic Option/Add Event，越枚举按 DYNAMIC_TYPE_UNRECOGNIZED 阻断（preview 与正式写簿同口径）；Subject Status 是 Rave 合法枚举（基线实物词），不得判混淆；Participant Status 等其他 EDC 本地词不属 Rave 词表，按适配器映射、写进 Rave Type 列阻断；',
            'versionHistory 行：{version, date, modifiedBy?, comments?}；',
            'subjectStatus 行：{status, condition}（受试者状态定义，条件用【表单.字段】记法）；matrix 行：{id, folder?, oid?, forms?: string[]}（访视→表单矩阵，folder 亦接受实物拼写 folrder，forms 可为分号/换行分隔文本）；',
            'project：{studyCode?, studyTitle?, protocolNumber?, sponsor?, dvpVersion?, dvpDate?, createdBy?}。零编造纪律：Version History 不在母本里预置历史——母本历史行不继承，只写本次运行有输入证据的行；versionHistory 缺省时按 project 的 dvpVersion/dvpDate/createdBy 合成一条本次生成行，无证据的列留空。',
            '填列义务：各规则页的 visits 列（Visit(s)/Visits Applied To）逐条都要交代——从输入证据（访视×表单矩阵、访视激活配置、事件窗口定义）推导真实访视名填入，概括词不算数；个别行推导不出就留空并列入待确认清单，不猜名，也不因个别行缺证据放弃整列。Manual Review 的 Query Targeted Field（relatedFields）、Dynamic 的 Discrepancy Text Message（discrepancyText），以及字段级页布尔编码列（Is Required / Query Future Date / Query Non-Conformance）必须逐行有真实值（布尔列 TRUE/FALSE）：模板或生成页真实声明该列却整列空时写簿直接拒绝 REQUIRED_COLUMN_ALL_EMPTY（不落盘、不消耗写簿配额），不能靠写后补写或特判绕过。写簿结果 columnFidelity 按列回报空值率与空值行标识（emptyKeys=待确认清单底稿）；ALL_EMPTY/PARTIAL 必须在交付汇报中处置（回填/待确认/说明依据），整列静默空是缺陷。',
            '宽容别名：form→formName、fields→targetField(首)+relatedFields(余)、message→discrepancyText、targetedField→targetField、targetField/targetedField/Query Targeted Field→relatedFields（manualReview）、message/Discrepancy Text Message→discrepancyText（dynamic）、CRF Page / Domain Name→formName（dynamic）、Unique ID (provide by DBD)→id（dynamic）、author/by→modifiedBy、change/description→comments、code→studyCode、name/title→studyTitle、protocolNo/registry→protocolNumber、version→dvpVersion、date→dvpDate。',
            '未识别键照常写出能识别的部分，并在结果 notices 逐条列出未识别键（UNKNOWN_KEYS_IGNORED）供核对；issues 是带诊断的行数统计（非阻断诊断计数）；阻断级诊断（RELATED_FIELDS_REQUIRED/LOGIC_NOT_STRUCTURED/DYNAMIC_TYPE_UNRECOGNIZED/MANUAL_REVIEW_FIELD_LEVEL_NOT_LISTING）直接拒绝 RULE_VALIDATION_BLOCKED，preview 同口径；覆盖已存在文件需显式 overwrite:true。',
          ].join(''),
        },
        overwrite: { type: 'boolean', description: '默认 false；显式 true 才允许覆盖已存在文件。' },
        preview: { type: 'boolean', description: '写前预审。仅在内存生成并校验草稿，返回候选摘要和诊断，不消耗写簿配额。' },
        expectedSha256: { ...string_type, description: '写前预审返回的候选摘要。写入内容或模板变化时必须重新预审。' },
        expectedTemporalDigest: { ...string_type, description: '可选：dm_dvp_scan 时间分页回执的 temporalDigest。给出时先校验同源（源已变结构化拒绝）；成功回执附顶层 temporalSummary（识别与未核计数如实回执，不代表验证结论，候选逐条待核）。' },
        runId: { ...string_type, description: '当前 Run 的 ID（可选）：提供或可从 Run 绑定解析时，写簿前校验本 Run 已有知识检索记录；不在 Run 内时跳过。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(async () => {
          const retrievalGate = await assertRetrievalGateRecorded({ knowledge, ctx, runId: args.runId });
          // 缺陷 c：模板注册表解析（工具层注入，write 层保持无 ctx 依赖）。
          // 显式 templatePath 优先（写簿层处理）；缺省时解析注册表最新版；注册表空显式失败。
          const registryReady = !consumer && typeof knowledge.templateLatest === 'function';
          const hasExplicitTemplate = (() => {
            try {
              const parsed = JSON.parse(args.documentJson) as { template?: { templatePath?: unknown; useRegistry?: unknown } };
              return parsed?.template?.templatePath !== undefined && parsed.template.templatePath !== ''
                || parsed?.template?.useRegistry === false;
            } catch { return true; /* 形状错误由写簿层显式拒绝，这里不重复报 */ }
          })();
          // §6：模板消费者显式失败，不静默用默认版——模板缺失/坏摘要/未知归属一律拒绝，
          // 不静默回退无母本骨架。注册表通道不可用且未显式指定模板（templatePath / useRegistry=false）时直接拒绝写簿。
          if (!registryReady && !hasExplicitTemplate) {
            throw new DvpError('TEMPLATE_UNRESOLVED', '模板未解析：知识通道未提供模板注册表读取（旧服务或 consume 模式），且未显式传 template.templatePath / template.useRegistry=false。模板消费不静默回退默认版——请先经控制面 /templates/register 注册母本，或显式指定模板后重试。');
          }
          const resolveTemplate = registryReady
            ? (): RegistryTemplate | undefined => {
              const latest = knowledge.templateLatest({ pluginId: DVP_PLUGIN_ID });
              return latest
                ? {
                  assetBase64: latest.assetBase64,
                  version: latest.version,
                  sha256: latest.sha256,
                  ...(latest.sourceProject !== undefined ? { sourceProject: latest.sourceProject } : {}),
                  pinnedVersion: latest.pinnedVersion,
                }
                : undefined;
            }
            : undefined;
          // R6 合约：同一工作区只允许一次成功写簿；写后不改（重写/补写一律拒绝，即便 overwrite:true）。
          // CR-01：写簿是创建/覆盖类入口，与读工具同口径过工作区白名单；
          // 真实路径不存在时 assertWorkspaceRoot 仍抛 DIRECTORY_NOT_FOUND，语义不变。
          const baseDir = assertWorkspaceRoot(args.directory);
          const prior = writtenWorkbooks.get(baseDir);
          if (prior) {
            // 正式链：进程内 Map 仅作同进程快速拒绝，权威在注入的持久化预留/fenceToken 守卫。
            if (formalChain) {
              throw new DvpError('WRITE_RESERVED', '正式链：本工作区已有写入占位（进程内快速拒绝），以持久化预留与 fenceToken 守卫为准。');
            }
            throw new DvpError(
              'WRITE_ONCE_VIOLATION',
              prior.status === 'writing'
                ? '本工作区已有一次写簿正在进行，不得并发重写。一次写、写后不改。'
                : `本工作区已写簿一次（${prior.target}，sha256 ${prior.sha256}）。一次写、写后不改：`
                + '请修正输入/映射后重新开始（新工作区）一次产出；不得重写或写后补写。',
            );
          }
          // P-07：检查与写盘之间存在 await 窗口，先落 writing 占位再 await，失败回滚，
          // 防并发两次调用都通过检查各写一份。
          writtenWorkbooks.set(baseDir, { status: 'writing', target: '', sha256: '' });
          let result;
          // r10-I3：可见源状态回执在落盘前组好（纯对象拼装，不再引用 try 内局部量）；
          // 正式 written 后只拼已算字段，不再读盘或 await；回执拼装不抛错、不释放已写占位
          // （占位释放只属于写失败路径，R6 语义：成功写后调用方必须收到结构化回执）。
          let inputExpectationPatch: { inputExpectation?: ReturnType<typeof inputExpectationUnavailableReceipt> } = {};
          // r10-I4I→r11：temporalSummary 在 try 内同一 derive 之后、落盘之前组好（写前组回执）；
          // 变源（摘要不符）写盘前结构化拒绝；未核统计如实回执（不拒整簿、不声称写即通过）；
          // written 后回执只拼已算值（不写后 derive）。
          let temporalSummaryReceipt: ReturnType<typeof temporalSummary> | undefined;
          try {
            const inputExpectation = await deriveAlsInputExpectation(args.directory);
            temporalSummaryReceipt = temporalSummary(inputExpectation, args.expectedTemporalDigest);
            // r10-I2：真无源（目录内未建立 ALS 输入期望）时显式标记，不静默省略、不标已核。
            if (!inputExpectation) inputExpectationPatch = { inputExpectation: inputExpectationUnavailableReceipt() };
            result = writeDvpWorkbook(args.directory, args.outputPath, args.documentJson, {
              overwrite: args.overwrite,
              preview: args.preview,
              expectedSha256: args.expectedSha256,
              ...(formalChain ? { formalChain } : {}),
              ...(resolveTemplate ? { resolveTemplate } : {}),
              ...(inputExpectation ? { inputExpectation } : {}),
            });
            if (args.preview) {
              // 预览不消费写一次额度：释放占位，保持原契约。
              writtenWorkbooks.delete(baseDir);
              return {
                ...result, preview: true, retrievalGate, ...inputExpectationPatch,
                ...(temporalSummaryReceipt ? { temporalSummary: temporalSummaryReceipt } : {}),
              };
            }
          } catch (error) {
            writtenWorkbooks.delete(baseDir);
            throw error;
          }
          writtenWorkbooks.set(baseDir, { status: 'written', target: result.outputPath, sha256: result.sha256 });
          return {
            ...result, retrievalGate, ...inputExpectationPatch,
            ...(temporalSummaryReceipt ? { temporalSummary: temporalSummaryReceipt } : {}),
          };
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_dvp_coverage_plan',
      description:
        '锚点驱动的应写清单工具（缺陷 f）：校验 coverage 清单（封闭形状），给出逐页锚点计数、T1 固定模式物化规则 IR 与对账预演；对照工作目录 ALS 的 active 字段/检查独立计数校验锚点量级（字段桶对 active 字段、规则桶对 active 检查+派生，规则三页各自锚点须为正、单页≤预期×1.5），明显缩水直接拒绝（COVERAGE_INPUT_UNDERCOVERAGE，拒绝「已写=清单」恒等自证）；source:"ALS" 锚点 ref 必须命中 ALS active 真实 id（字段 formOid.fieldOid / 检查 checkName / 派生 derivationName），未知 ref 拒绝（COVERAGE_ANCHOR_REF_UNKNOWN）。'
        + '清单在生成前产出（锚点来自 ALS/方案消化），工作目录存在 ALS 输入时写簿必须带 coverage（缺失 COVERAGE_PLAN_REQUIRED），写簿时强制对账+量级护栏（缩水/过量/锚外写/重复引用一律 COVERAGE_GUARDRAIL_FAIL）——'
        + '评判标准是锚点覆盖率，不是模型的自我感觉；清单文件可由本工具写出（outPath）。'
        + '工作目录内无可用 ALS 输入时，回执 inputExpectation 显式标 COVERAGE_INPUT_EXPECTATION_UNAVAILABLE'
        + '（status=UNAVAILABLE，未核——不得视为已对照真实输入核验；锚点命中核验仅覆盖 source:"ALS"，PROTOCOL/FORM_VISIT 等来源不在核验范围）。'
        + 'expectedTemporalDigest（可选）先校验同源（源已变拒绝）；回执附顶层 temporalSummary（同源识别与未核计数如实投影，不代表验证结论；程序未能验证不等于临床错误，候选逐条待核）。',
      parameters: {
        directory: { ...string_type, required: true, description: '工作目录绝对路径；manifestPath/outPath 必须落在其中。' },
        manifestPath: {
          ...string_type,
          description: '应写清单文件路径（相对 directory）：JSON（kind=dvp-coverage-manifest）。与 anchorsJson 二选一（唯一清单输入路径；同时给出按 COVERAGE_MANIFEST_INVALID 拒绝，不同结构原因，不静默丢参）。',
        },
        anchorsJson: {
          type: 'string',
          description: '内联清单 JSON 字符串（与 manifestPath 二选一；同结构 {schemaVersion:1, kind:"dvp-coverage-manifest", anchors:[...]}；同时给出按 COVERAGE_MANIFEST_INVALID 拒绝）。',
        },
        outPath: {
          ...string_type,
          description: '可选：校验通过后把规范清单写到该相对路径（供写簿时 documentJson.coverage 文件引用）。',
        },
        runId: { ...string_type, description: '当前 Run 的 ID（可选）：提供或可从 Run 绑定解析时，校验本 Run 已有知识检索记录；不在 Run 内时跳过。' },
        expectedTemporalDigest: { ...string_type, description: '可选：dm_dvp_scan 时间分页回执的 temporalDigest；给出时先校验同源，源已变结构化拒绝。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(async () => {
          const retrievalGate = await assertRetrievalGateRecorded({ knowledge, ctx, runId: args.runId });
          // CR-01：清单写盘（outPath）是覆盖类入口，与读工具同口径过工作区白名单；
          // DIRECTORY_NOT_ALLOWED 不得被下方 DIRECTORY_NOT_FOUND 兜底掩盖，故在 try 之外先校验。
          const allowedRoot = assertWorkspaceRoot(args.directory);
          let base: string;
          try {
            base = resolveWithinDirectory(allowedRoot, '.', 'DIRECTORY_NOT_FOUND');
          } catch {
            throw new DvpError('DIRECTORY_NOT_FOUND', `工作目录不存在：${args.directory}`);
          }
          // A01-02 r9（主控裁决）：清单输入二选一是硬约束——同给/全缺两种非法组合分别给不同结构原因，
          // 修复同给组合此前被静默丢参（复用既有 COVERAGE_MANIFEST_INVALID 错误体系，不新增错误码）。
          assertExclusiveManifestInput(args);
          let raw: unknown;
          if (args.manifestPath) {
            let manifestFile: string;
            try {
              manifestFile = resolveWithinDirectory(base, args.manifestPath, 'COVERAGE_REF_OUTSIDE_DIRECTORY');
            } catch {
              throw new DvpError('COVERAGE_REF_OUTSIDE_DIRECTORY', '应写清单必须落在 directory 内');
            }
            try {
              raw = JSON.parse(readFileSync(manifestFile, 'utf8'));
            } catch (error) {
              if (error instanceof DvpError) throw error;
              throw new DvpError('COVERAGE_FILE_NOT_FOUND', `应写清单不可读：${args.manifestPath}`);
            }
          } else if (args.anchorsJson) {
            try {
              raw = JSON.parse(args.anchorsJson);
            } catch {
              throw new DvpError('COVERAGE_MANIFEST_INVALID', 'anchorsJson 不是合法 JSON');
            }
          } else {
            throw new DvpError('COVERAGE_MANIFEST_INVALID', 'manifestPath 与 anchorsJson 二选一必填');
          }
          const manifest = parseCoverageManifest(raw);
          // R8 防缩水：对照目录内 ALS 独立计数（active 字段/检查/派生）校验锚点量级，拒绝恒等自证。
          const inputExpectation = await deriveAlsInputExpectation(base);
          // r10-I4I：同源摘要先校验（变源先拒）；清单可放行——未核统计随 temporalSummary 如实回执。
          const temporalSummaryReceipt = temporalSummary(inputExpectation, args.expectedTemporalDigest);
          let inputCoverage: ReturnType<typeof checkCoverageAgainstInputExpectation> | undefined;
          if (inputExpectation) {
            // P0-4：source:'ALS' 锚点 ref 必须命中 ALS active 真实 id（字段 formOid.fieldOid / 检查 checkName / 派生 derivationName）。
            const unknownRefs = unknownAlsAnchorRefs(manifest, inputExpectation);
            if (unknownRefs.length) {
              throw new DvpError(
                'COVERAGE_ANCHOR_REF_UNKNOWN',
                `应写清单存在未命中 ALS active 集合的 source:'ALS' 锚点 ref：${unknownRefs.slice(0, 10).join('；')}${unknownRefs.length > 10 ? `（+${unknownRefs.length - 10} 条）` : ''}。FieldEditChecks 锚点 ref 必须是 ALS active 字段 formOid.fieldOid，EditChecks/ManualReview/Dynamic 必须是 active 检查 checkName 或派生 derivationName。`,
              );
            }
            inputCoverage = checkCoverageAgainstInputExpectation(manifest, inputExpectation);
            if (!inputCoverage.ok) {
              throw new DvpError(
                'COVERAGE_INPUT_UNDERCOVERAGE',
                `应写清单相对 ALS 输入明显缩水（拒绝恒等自证）：${inputCoverage.detail}。必须逐页全量覆盖 ALS active 表单/字段/检查（禁止抽样或示例式截断；上下文不足时分窗口读取或 bulk 分批写入，锚点范围不得减少）。`,
              );
            }
          }
          // r10-I4I：把 ALS 独立抽取的日期窗证据传给物化（ALS DATE_WINDOW 锚点按真实 actionTarget 定目标）。
          const materialized = materializeUniversalRules(manifest, inputExpectation?.dateWindows);
          // 对账预演（无已写规则）：全量锚点都算待写，给出护栏目标。
          const preview = reconcileCoverage(manifest, pageRulesFromSections({}));
          const counts = {} as Record<CoveragePage, { anchors: number; universal: number }>;
          for (const row of preview.rows) {
            counts[row.page] = {
              anchors: row.anchors,
              universal: manifest.anchors.filter((a) => a.page === row.page && a.pattern !== undefined).length,
            };
          }
          const manifestJson = JSON.stringify(manifest);
          let writtenPath: string | undefined;
          if (args.outPath) {
            const outAbs = resolveWithinDirectory(base, args.outPath, 'COVERAGE_REF_OUTSIDE_DIRECTORY');
            mkdirSync(dirname(outAbs), { recursive: true });
            writeFileSync(outAbs, manifestJson, 'utf8');
            writtenPath = outAbs;
          }
          return {
            ok: true,
            retrievalGate,
            roundId: manifest.roundId ?? null,
            counts,
            totals: preview.totals,
            guardrailRatioTarget: COVERAGE_GUARDRAIL_RATIO,
            inputExpectation: inputExpectation ? {
              status: 'OK' as const,
              sources: inputExpectation.sources,
              activeForms: inputExpectation.activeForms,
              activeFields: inputExpectation.activeFields,
              activeChecks: inputExpectation.activeChecks,
              activeDerivations: inputExpectation.activeDerivations,
            } : inputExpectationUnavailableReceipt(),
            temporalSummary: temporalSummaryReceipt,
            ...(inputCoverage ? { inputCoverage: inputCoverage.rows } : {}),
            materializedRules: materialized.rules,
            unmaterializedAnchors: materialized.unmaterialized,
            manifestSha256: createHash('sha256').update(manifestJson).digest('hex'),
            ...(writtenPath ? { writtenPath, notice: '写簿时在 documentJson.coverage 引用该清单文件即可强制对账+量级护栏。' } : {}),
          };
        });
      },
    }),
  );
}

// KA15 黄金集需要的自持知识导出（平台种子单一来源仍是 knowledge-seeds.ts）。
export { dvpSeeds, dvpKnowledgeContribution, DVP_PLUGIN_ID, DVP_SEED_VERSION } from './knowledge-seeds.js';
// 对照引擎入口与兼容导出（供 scripts/dvp-round-comparison.mjs 从已构建产物调用）。
export {
  compareRound, readWorkbookGrids, writeMinimalXlsx, buildFieldDictionary, extractRules, comparePage, pageOfSheet,
} from './compare/index.js';
