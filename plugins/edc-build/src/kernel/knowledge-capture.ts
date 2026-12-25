/** edc_build_knowledge_capture 处理函数与差异集证据校验（口径照 dm-dvp 的沉淀合同）：
 *  沉淀唯一合法输入是本轮 AI/人工 ALS 对照差异集 manifest；基线必须是已注册的 edc-build 模板，
 *  仅接受逐条归因为 T2 的非空差异集，逐条差异文本交平台角色推理校验器判定是否照抄；通过后提交安全捕获（CANDIDATE，不激活）。 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { SafeCaptureInput } from '@ec-clinical/platform-knowledge/safety';
import { EdcBuildError } from '../errors.js';
import { EDC_BUILD_PLUGIN_ID } from '../knowledge-seeds.js';
import {
  buildFreshCaseRequest,
  openFreshCase,
  type CaptureRuntime,
  type LearningCaseOpener,
} from './learning-case-open.js';
import { resolveWithinDirectory, resolveWorkspaceDirectory } from './tools/input-source.js';

export interface RoleReasoningInputLike {
  applicability: string[];
  method: string;
  validationStrategy: string;
  limitations: string[];
}

export interface RoleReasoningIssueLike {
  code: string;
  field: string;
  detail: string;
}

export interface RoleReasoningValidator {
  (input: RoleReasoningInputLike, options?: { referenceTexts?: string[] }): { ok: boolean; issues: RoleReasoningIssueLike[] };
}

/** 知识通道最小结构面：templateBySha 可能尚未随客户端类型合入，按简报同签名做结构调用。 */
export interface TemplateByShaTemplate {
  version?: number;
  sha256?: string;
  sourceProject?: string;
}

export interface CaptureKnowledge {
  templateBySha?: (input: { pluginId: string; sha256: string; includeAsset?: boolean }) =>
    Promise<{ template: TemplateByShaTemplate | null } | null> | { template: TemplateByShaTemplate | null } | null;
  captureSafeAbstract?: (
    context: { pluginId: string; projectId: string; roleId?: string; scenario?: string; roleVersion?: string },
    input: SafeCaptureInput,
    proposedBy?: string,
    expectedSourceRunId?: string,
  ) => unknown;
  learningCaseOpen?: (request: unknown, input: unknown) => unknown;
}

const SAFE_CAPTURE_KEYS = new Set([
  'schemaVersion', 'idempotencyKey', 'applicability', 'method', 'validationStrategy', 'limitations', 'syntheticCases', 'version',
  'sourceCaseId', 'projectId', 'directory', 'diffManifestPath', 'topics', 'cardMeta', 'title', 'roleId', 'scenario',
]);

const DIFF_MANIFEST_KEYS = new Set([
  'schemaVersion', 'kind', 'roundId', 'runId', 'baseline', 'generated', 'sections', 'differingTotal',
  'attribution', 'itemsRef', 'itemsSha256',
]);
const DIFF_ARM_KEYS = new Set(['sha256', 'format']);
const DIFF_SECTION_NAMES = ['folders', 'forms', 'fields', 'dictionaries', 'matrices'] as const;
const DIFF_SECTION_COUNT_KEYS = ['baselineCount', 'generatedCount', 'matched', 'differing'] as const;
const DIFF_ATTRIBUTION_KEYS = ['t1', 't2', 't3', 'templateDrift', 'pluginDefect', 'unclassified'] as const;
const DIFF_ATTRIBUTION_KEY_SET = new Set<string>(DIFF_ATTRIBUTION_KEYS);

interface SafeCaptureArgsChecked {
  schemaVersion: 1;
  idempotencyKey: string;
  applicability: string[];
  method: string;
  validationStrategy: string;
  limitations: string[];
  syntheticCases: Array<{ input: string; expected: string }>;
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

export interface ParsedDiffEvidence {
  roundId: string;
  runId: string;
  sha256: string;
  differingTotal: number;
  attribution: Record<string, number>;
  referenceTexts?: string[];
}

let testValidator: RoleReasoningValidator | undefined;

/** 仅测试用：平台包尚未构建出 validateRoleReasoning 时可注入同签名本地桩（生产不设置）。 */
export function setRoleReasoningValidatorForTests(validator: RoleReasoningValidator | undefined): void {
  testValidator = validator;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function invalid(detail: string): never {
  throw new EdcBuildError('DIFF_MANIFEST_INVALID', detail);
}

function shapeInvalid(detail: string): never {
  throw new EdcBuildError('KNOWLEDGE_SAFE_SHAPE_INVALID', detail);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function requireNonEmptyText(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) shapeInvalid(`${field} 必填且必须是非空字符串`);
  return value.trim();
}

function textList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    shapeInvalid(`${field} 必须是字符串数组`);
  }
  return value as string[];
}

function parseSyntheticCases(value: unknown): Array<{ input: string; expected: string }> {
  if (!Array.isArray(value)) shapeInvalid('syntheticCases 必填且必须是数组');
  return value.map((item) => {
    if (!isRecord(item) || typeof item.input !== 'string' || typeof item.expected !== 'string') {
      shapeInvalid('syntheticCases 每项必须是 {input,expected} 字符串对');
    }
    return { input: item.input, expected: item.expected };
  });
}

function parseSafeCaptureArgs(raw: unknown): SafeCaptureArgsChecked {
  if (!isRecord(raw)) shapeInvalid('参数必须是对象');
  if (raw.schemaVersion !== 1 || Object.keys(raw).some((key) => !SAFE_CAPTURE_KEYS.has(key))) {
    shapeInvalid('只接受安全抽象六字段、idempotencyKey、sourceCaseId/projectId、directory/diffManifestPath 与 topics/cardMeta/title');
  }
  const sourceCaseId = raw.sourceCaseId === undefined ? undefined : requireNonEmptyText(raw.sourceCaseId, 'sourceCaseId');
  const projectId = requireNonEmptyText(raw.projectId, 'projectId');
  const directory = requireNonEmptyText(raw.directory, 'directory');
  const diffManifestPath = requireNonEmptyText(raw.diffManifestPath, 'diffManifestPath');
  if (typeof raw.idempotencyKey !== 'string' || !raw.idempotencyKey.trim()) shapeInvalid('idempotencyKey 必填');
  if (typeof raw.version !== 'string' || !raw.version.trim()) shapeInvalid('version 必填');
  if (typeof raw.method !== 'string') shapeInvalid('method 必须是字符串');
  if (typeof raw.validationStrategy !== 'string') shapeInvalid('validationStrategy 必须是字符串');
  const applicability = textList(raw.applicability, 'applicability');
  const limitations = textList(raw.limitations, 'limitations');
  const syntheticCases = parseSyntheticCases(raw.syntheticCases);
  if (typeof raw.title !== 'string' || !raw.title.trim() || raw.title.trim().length > 200) {
    shapeInvalid('title 必填：1–200 字符的内容化标题（去项目化，不得为空或用 Safe abstraction 模板标题）');
  }
  if (!Array.isArray(raw.topics) || !raw.topics.length || raw.topics.some((topic) => typeof topic !== 'string' || !topic.trim())) {
    shapeInvalid('topics 必填：非空字符串数组（词形与目录核准由平台服务层裁决）');
  }
  if (raw.cardMeta !== undefined && !isRecord(raw.cardMeta)) {
    shapeInvalid('cardMeta 必须是对象（封闭键校验由平台服务层执行）');
  }
  if (raw.roleId !== undefined && typeof raw.roleId !== 'string') shapeInvalid('roleId 必须是字符串');
  if (raw.scenario !== undefined && typeof raw.scenario !== 'string') shapeInvalid('scenario 必须是字符串');
  return {
    schemaVersion: 1,
    idempotencyKey: raw.idempotencyKey,
    applicability,
    method: raw.method,
    validationStrategy: raw.validationStrategy,
    limitations,
    syntheticCases,
    version: raw.version,
    ...(sourceCaseId !== undefined ? { sourceCaseId } : {}),
    projectId,
    directory,
    diffManifestPath,
    title: raw.title.trim(),
    topics: (raw.topics as string[]).map((topic) => topic.trim()),
    ...(raw.cardMeta !== undefined ? { cardMeta: raw.cardMeta } : {}),
    ...(typeof raw.roleId === 'string' ? { roleId: raw.roleId } : {}),
    ...(typeof raw.scenario === 'string' ? { scenario: raw.scenario } : {}),
  };
}

function validateArm(value: unknown, label: string): { sha256: string; format: string } {
  if (!isRecord(value)) invalid(`${label} 必须是对象`);
  for (const key of Object.keys(value)) if (!DIFF_ARM_KEYS.has(key)) invalid(`${label} 未识别键：${key}`);
  if (typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(value.sha256)) {
    invalid(`${label}.sha256 必须是 64 位十六进制`);
  }
  if (typeof value.format !== 'string' || !value.format.trim()) invalid(`${label}.format 必须是非空字符串`);
  return { sha256: value.sha256.toLowerCase(), format: value.format };
}

function validateSections(value: unknown): number {
  if (!isRecord(value)) invalid('sections 必须是对象');
  const keys = Object.keys(value);
  if (keys.length !== DIFF_SECTION_NAMES.length || DIFF_SECTION_NAMES.some((name) => !(name in value))) {
    invalid('sections 必须恰含 folders、forms、fields、dictionaries、matrices');
  }
  let differingTotal = 0;
  for (const name of DIFF_SECTION_NAMES) {
    const section = value[name];
    if (!isRecord(section)) invalid(`sections.${name} 必须是对象`);
    const allowed = new Set<string>(DIFF_SECTION_COUNT_KEYS);
    for (const key of Object.keys(section)) if (!allowed.has(key)) invalid(`sections.${name} 未识别键：${key}`);
    for (const field of DIFF_SECTION_COUNT_KEYS) {
      if (!isNonNegativeInt(section[field])) invalid(`sections.${name}.${field} 必须是非负整数`);
    }
    differingTotal += section.differing as number;
  }
  return differingTotal;
}

function validateAttribution(value: unknown, differingTotal: number): Record<string, number> {
  if (!isRecord(value)) invalid('attribution 必须是对象');
  const attribution: Record<string, number> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!DIFF_ATTRIBUTION_KEY_SET.has(key)) invalid(`attribution 未识别键：${key}`);
    if (!isNonNegativeInt(entry)) invalid(`attribution.${key} 必须是非负整数`);
    attribution[key] = entry;
  }
  for (const key of DIFF_ATTRIBUTION_KEYS) if (attribution[key] === undefined) attribution[key] = 0;
  const attributed = Object.values(attribution).reduce((sum, entry) => sum + entry, 0);
  if (attributed !== differingTotal) {
    invalid(`attribution 合计 ${attributed} ≠ sections.differing 合计 ${differingTotal}：每条差异都要归因`);
  }
  if (attribution.t2 !== differingTotal) {
    throw new EdcBuildError('DIFF_T2_REQUIRED', '通用候选只接受逐条确认为可迁移经验的差异集。混合归因需先拆分并单独复核。');
  }
  return attribution;
}

function valueTexts(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return value.trim() ? [value] : [];
  if (typeof value === 'number' || typeof value === 'boolean') return [String(value)];
  try {
    return [JSON.stringify(value)];
  } catch {
    return [];
  }
}

function validateItemsEvidence(
  base: string,
  ref: string,
  sha256: string,
  differingTotal: number,
): string[] {
  let itemsPath: string;
  try {
    itemsPath = resolveWithinDirectory(base, ref, 'DIFF_MANIFEST_OUTSIDE_DIRECTORY');
  } catch {
    throw new EdcBuildError('DIFF_MANIFEST_OUTSIDE_DIRECTORY', 'itemsRef 必须落在 directory 内');
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(itemsPath);
  } catch {
    invalid(`itemsRef 文件不存在：${ref}`);
  }
  const actualSha = createHash('sha256').update(bytes).digest('hex');
  if (actualSha !== sha256.toLowerCase()) invalid('itemsSha256 与盘上逐条差异文件摘要不一致');
  const text = bytes.toString('utf8').trim();
  const lines = text === '' ? [] : text.split(/\r?\n/);
  if (lines.length !== differingTotal) {
    invalid(`逐条差异行数 ${lines.length} ≠ differingTotal ${differingTotal}`);
  }
  const referenceTexts: string[] = [];
  for (const line of lines) {
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      invalid('逐条差异不是合法 NDJSON');
    }
    if (!isRecord(row)) invalid('逐条差异行必须是对象');
    referenceTexts.push(...valueTexts(row.baseline), ...valueTexts(row.generated));
  }
  return referenceTexts;
}

async function verifyBaselineDelivered(knowledge: CaptureKnowledge, sha256: string): Promise<void> {
  if (typeof knowledge.templateBySha !== 'function') {
    throw new EdcBuildError('DIFF_BASELINE_UNVERIFIABLE', '知识通道未提供模板注册表读取，无法核验对比基线=已交付 edc-build 模板；拒绝沉淀。');
  }
  let response: unknown;
  try {
    response = await Promise.resolve(knowledge.templateBySha({ pluginId: EDC_BUILD_PLUGIN_ID, sha256 }));
  } catch (error) {
    if (error instanceof EdcBuildError) throw error;
    if (error instanceof Error && /^[A-Z][A-Z0-9_]+/.test(error.message)) {
      const code = error.message.split(':')[0] ?? 'DIFF_BASELINE_UNVERIFIABLE';
      throw new EdcBuildError(code, error.message);
    }
    throw new EdcBuildError('DIFF_BASELINE_UNVERIFIABLE', `模板注册表读取失败：${error instanceof Error ? error.message : String(error)}`);
  }
  const template = isRecord(response) ? response.template : undefined;
  if (!isRecord(template)) {
    throw new EdcBuildError(
      'DIFF_BASELINE_NOT_DELIVERED',
      `差异集基线 sha256=${sha256} 不是平台模板注册表已登记的 edc-build 母本（任一版本均可）。不得用自造文件充当基线。`,
    );
  }
  if (typeof template.sha256 === 'string' && template.sha256.toLowerCase() !== sha256.toLowerCase()) {
    throw new EdcBuildError('DIFF_BASELINE_NOT_DELIVERED', `模板注册表返回摘要 ${template.sha256} 与基线 ${sha256} 不一致。`);
  }
}

export async function validateDiffManifest(base: string, diffManifestPath: string, knowledge: CaptureKnowledge): Promise<ParsedDiffEvidence> {
  let manifestPath: string;
  try {
    manifestPath = resolveWithinDirectory(base, diffManifestPath, 'DIFF_MANIFEST_OUTSIDE_DIRECTORY');
  } catch {
    throw new EdcBuildError('DIFF_MANIFEST_OUTSIDE_DIRECTORY', '差异集 manifest 必须落在 directory 内');
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(manifestPath);
  } catch {
    throw new EdcBuildError('DIFF_MANIFEST_NOT_FOUND', `差异集 manifest 不存在：${diffManifestPath}（先跑 edc_build_als_diff 产出本轮对照）`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    invalid('差异集 manifest 不是合法 JSON');
  }
  if (!isRecord(parsed)) invalid('manifest 必须是对象');
  for (const key of Object.keys(parsed)) if (!DIFF_MANIFEST_KEYS.has(key)) invalid(`manifest 未识别键：${key}`);
  if (parsed.schemaVersion !== 1) invalid('schemaVersion 必须 1');
  if (parsed.kind !== 'edc-build-round-diff') invalid('kind 必须 edc-build-round-diff');
  const roundId = typeof parsed.roundId === 'string' && parsed.roundId.trim() ? parsed.roundId.trim() : '';
  const runId = typeof parsed.runId === 'string' && parsed.runId.trim() ? parsed.runId.trim() : '';
  if (!roundId || !runId) invalid('roundId 与 runId 必填');
  const baseline = validateArm(parsed.baseline, 'baseline');
  validateArm(parsed.generated, 'generated');
  await verifyBaselineDelivered(knowledge, baseline.sha256);
  const sectionDiffering = validateSections(parsed.sections);
  if (!isNonNegativeInt(parsed.differingTotal)) invalid('differingTotal 必须是非负整数');
  if (parsed.differingTotal !== sectionDiffering) {
    invalid(`differingTotal ${parsed.differingTotal} ≠ sections.differing 合计 ${sectionDiffering}`);
  }
  if (parsed.differingTotal === 0) {
    throw new EdcBuildError('CAPTURE_EMPTY_DIFF_REFUSED', '本轮差异为 0：无差异无可沉淀，不允许直接沉淀。');
  }
  const attribution = validateAttribution(parsed.attribution, parsed.differingTotal);
  // P-26：itemsRef 与 itemsSha256 必填（两键全省略曾经绕过逐条证据校验），缺失即拒绝，
  // 并由 validateItemsEvidence 核对盘上文件 sha256 与行数。
  if (typeof parsed.itemsRef !== 'string' || !parsed.itemsRef.trim()
    || typeof parsed.itemsSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(parsed.itemsSha256)) {
    invalid('逐条差异证据不完整：itemsRef 与 itemsSha256 必填');
  }
  const referenceTexts = validateItemsEvidence(base, parsed.itemsRef.trim(), parsed.itemsSha256, parsed.differingTotal);
  return {
    roundId,
    runId,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    differingTotal: parsed.differingTotal,
    attribution,
    ...(referenceTexts !== undefined ? { referenceTexts } : {}),
  };
}

async function loadPlatformValidator(): Promise<RoleReasoningValidator> {
  let module: unknown;
  try {
    module = await import('@ec-clinical/platform-knowledge');
  } catch {
    module = undefined;
  }
  const fn = isRecord(module) ? module.validateRoleReasoning : undefined;
  if (typeof fn !== 'function') {
    throw new EdcBuildError(
      'KNOWLEDGE_REASONING_VALIDATOR_UNAVAILABLE',
      '平台知识包未导出 validateRoleReasoning，无法校验角色推理；拒绝沉淀。',
    );
  }
  return fn as RoleReasoningValidator;
}

async function validateReasoning(args: SafeCaptureArgsChecked, referenceTexts?: string[]): Promise<void> {
  const validator = testValidator ?? await loadPlatformValidator();
  const result = await Promise.resolve(validator(
    { applicability: args.applicability, method: args.method, validationStrategy: args.validationStrategy, limitations: args.limitations },
    referenceTexts !== undefined ? { referenceTexts } : undefined,
  ));
  if (result.ok) return;
  const issues = Array.isArray(result.issues) ? result.issues : [];
  const firstCode = issues[0]?.code ?? 'KNOWLEDGE_REASONING_REJECTED';
  const detail = issues.length
    ? `角色推理校验未通过：${issues.map((issue) => `${issue.code}[${issue.field}]: ${issue.detail}`).join('；')}`
    : '角色推理校验未通过';
  throw new EdcBuildError(firstCode, detail);
}

function buildSafeCaptureInput(args: SafeCaptureArgsChecked): SafeCaptureInput {
  return {
    schemaVersion: 1,
    idempotencyKey: args.idempotencyKey,
    abstraction: {
      applicability: args.applicability,
      method: args.method,
      validationStrategy: args.validationStrategy,
      limitations: args.limitations,
      syntheticCases: args.syntheticCases,
      version: args.version,
    },
    title: args.title,
    topics: args.topics,
    ...(args.cardMeta !== undefined ? { cardMeta: args.cardMeta as SafeCaptureInput['cardMeta'] } : {}),
  };
}

function mapCaptureError(error: unknown): unknown {
  if (error instanceof EdcBuildError) return error;
  if (error instanceof Error) {
    if (error.message === 'LEARNING_CASE_NOT_FOUND') {
      return new EdcBuildError(
        'LEARNING_CASE_NOT_FOUND',
        '个案不存在或不可见。请核对当前授权项目 UUID 和本轮 PENDING 个案引用。尚无个案时请通过受控 /learning/cases/open 入口申请。',
      );
    }
    const coded = /^(KNOWLEDGE_[A-Z0-9_]+)/.exec(error.message);
    if (coded) return new EdcBuildError(coded[1]!, error.message);
    if (/^[A-Z][A-Z0-9_]+$/.test(error.message)) return new EdcBuildError(error.message, error.message);
  }
  return error;
}

function pickOpener(runtime: CaptureRuntime, knowledge: CaptureKnowledge): LearningCaseOpener {
  const opener = typeof runtime.learningCaseOpen === 'function'
    ? runtime
    : typeof knowledge.learningCaseOpen === 'function' ? knowledge : undefined;
  if (!opener) {
    throw new EdcBuildError('KNOWLEDGE_LEARNING_CASE_UNAVAILABLE', '知识通道未提供 learningCaseOpen，无法新开学习个案。');
  }
  return opener as LearningCaseOpener;
}

function captureContextOf(
  captureArgs: SafeCaptureArgsChecked,
  roleId: string | undefined,
  roleVersion: string | undefined,
  scenario: string | undefined,
): { pluginId: string; projectId: string; roleId?: string; scenario?: string; roleVersion?: string } {
  return {
    pluginId: EDC_BUILD_PLUGIN_ID,
    projectId: captureArgs.projectId,
    ...(roleId !== undefined ? { roleId } : {}),
    ...(scenario !== undefined ? { scenario } : {}),
    ...(roleVersion !== undefined ? { roleVersion } : {}),
  };
}

/** 工具处理函数：校验差异集与角色推理后提交平台安全捕获（候选，不激活），返回捕获回执。 */
export async function executeKnowledgeCaptureTool(
  args: unknown,
  knowledge: CaptureKnowledge,
  runtime: CaptureRuntime = {},
): Promise<Record<string, unknown>> {
  if (process.env.NODE_ENV === 'production') {
    return {
      ok: false,
      code: 'KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED',
      detail: '请通过企业网关认证并授权后提交 POST /learning/capture-safe。',
    };
  }
  if (!isRecord(args)) shapeInvalid('参数必须是对象');
  if (typeof args.directory !== 'string' || !args.directory.trim()) {
    throw new EdcBuildError('DIRECTORY_NOT_FOUND', `工作目录不存在：${String(args.directory)}`);
  }
  let base: string;
  try {
    base = resolveWorkspaceDirectory(args.directory, 'DIRECTORY_NOT_FOUND', 'INPUT_PATH_OUTSIDE_WORKSPACE');
  } catch (error) {
    // 越界路径保留原 code 直传，不吞成 DIRECTORY_NOT_FOUND
    if (error instanceof EdcBuildError && error.code === 'INPUT_PATH_OUTSIDE_WORKSPACE') throw error;
    throw new EdcBuildError('DIRECTORY_NOT_FOUND', `工作目录不存在：${args.directory}`);
  }
  if (typeof args.diffManifestPath !== 'string' || !args.diffManifestPath.trim()) {
    invalid('diffManifestPath 必须是非空字符串');
  }
  const diff = await validateDiffManifest(base, args.diffManifestPath, knowledge);
  const captureArgs = parseSafeCaptureArgs(args);
  await validateReasoning(captureArgs, diff.referenceTexts);
  const input = buildSafeCaptureInput(captureArgs);
  const roleId = runtime.roleId ?? captureArgs.roleId;
  const roleVersion = runtime.roleVersion;
  let sourceCaseId = captureArgs.sourceCaseId;
  const opener = sourceCaseId ? undefined : pickOpener(runtime, knowledge);
  const captureSafeAbstract = knowledge.captureSafeAbstract;
  if (typeof captureSafeAbstract !== 'function') {
    throw new EdcBuildError('KNOWLEDGE_CAPTURE_UNAVAILABLE', '知识通道未提供 captureSafeAbstract，无法沉淀候选。');
  }
  let caseOpened = false;
  let scenario = captureArgs.scenario;
  if (!sourceCaseId && opener) {
    scenario = captureArgs.scenario ?? 'edc.distill';
    const request = buildFreshCaseRequest({
      projectId: captureArgs.projectId,
      roleId: roleId ?? 'clinical.edc-builder',
      scenario,
      ...(roleVersion ? { roleVersion } : {}),
      witnessRunId: diff.runId,
      captureRunId: runtime.runId ?? diff.runId,
      contributor: EDC_BUILD_PLUGIN_ID,
    });
    sourceCaseId = await openFreshCase(request, opener);
    caseOpened = true;
  }
  const captureContext = captureContextOf(captureArgs, roleId, roleVersion, scenario);
  let receipt: unknown;
  try {
    receipt = await Promise.resolve(captureSafeAbstract(
      captureContext,
      { ...input, sourceCaseId: sourceCaseId as string },
      undefined,
      diff.runId,
    ));
  } catch (error) {
    throw mapCaptureError(error);
  }
  const receiptRecord = isRecord(receipt) ? receipt : {};
  return {
    ok: true,
    code: 'OK',
    ...receiptRecord,
    caseId: sourceCaseId,
    caseOpened,
    diffEvidence: {
      roundId: diff.roundId,
      runId: diff.runId,
      sha256: diff.sha256,
      differingTotal: diff.differingTotal,
      attribution: diff.attribution,
    },
  };
}
