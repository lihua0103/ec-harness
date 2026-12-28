/** EDC 构建插件入口：只接线（inject/apply/注册种子与验证器/注册工具），不含业务逻辑。
 *  业务逻辑在 src/kernel（编译/对账/经验/基准/对照/设计编译/沉淀）与 src/edc（族适配器）。 */
import type { Context } from '@deepseek-ai/cordis';
import { defineTool, type InferValue, type ToolExecution } from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-skill';
import type {} from '@deepseek-ai/dsh-user-questions';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isClinicalConsumer } from '@ec-clinical/platform-knowledge/cordis';
import { EdcBuildError, errorCodeOf } from './errors.js';
import { decodeInput } from './input.js';
import { parseMatrix } from './model/matrix.js';
import { normalizeRulings } from './model/rulings.js';
import { compile, deriveOid } from './kernel/compile.js';
import { reconcile } from './kernel/reconcile.js';
import { benchmark } from './kernel/benchmark.js';
import { droppedRows } from './kernel/ops.js';
import { edcBuildAdapterFor } from './edc/registry.js';
import { emitSpreadsheetML, parseSpreadsheetML } from './edc/rave/xls.js';
import { applyAlsPartialRebind, EDC_ALS_PARTIAL_REBIND_FLAG, edcAlsPartialRebindEnabled, type AlsPartialRebindPatch } from './edc/rave/shared-dictionary.js';
import { edcBuildSeeds, EDC_BUILD_PLUGIN_ID, EDC_BUILD_SEED_VERSION } from './knowledge-seeds.js';
import { reviewMethods, reviewConsumerMethods } from './review-methods.js';
import { edcBuildValidatorSuites } from './knowledge-validators.js';
import { executeAlsDiffTool } from './kernel/tools/als-diff-tool.js';
import { executeFromDesignTool, executeAlsNormalizeTool } from './kernel/tools/design-compile-tool.js';
import { executeKnowledgeCaptureTool, type CaptureKnowledge, type CaptureRuntime } from './kernel/knowledge-capture.js';
import { executeAttributeRoundTool } from './kernel/attribution/index.js';
import { executeAlsEvidenceVerifyTool } from './edc/rave/als-evidence-tool.js';
import { EDC_BUILD_SKILL_NAME, EDC_BUILD_SKILL_DESCRIPTION, EDC_BUILD_SKILL_CONTENT } from './skill.js';

export { alsDiffRound } from './kernel/als-diff/index.js';
export { benchmarkWorkbooks, type BenchmarkWorkbooksInput } from './kernel/benchmark-workbooks.js';
export { normalizeAlsWorkbook, designToSpreadsheetML } from './kernel/design-compile/index.js';
export { readAlsWorkbook } from './model/als-workbook.js';
export { readAlsEvidence } from './edc/rave/als-evidence-grid.js';
export { compareAlsEvidence, verifyAlsEvidenceSpreadsheetMl, validateAlsEvidenceExpectation } from './edc/rave/als-evidence-compare.js';
export type {
  AlsEvidenceActual,
  AlsEvidenceDifference,
  AlsEvidenceDictionaryActual,
  AlsEvidenceDictionaryEntryActual,
  AlsEvidenceDictionaryEntryExpectation,
  AlsEvidenceDictionaryExpectation,
  AlsEvidenceDraftActual,
  AlsEvidenceDraftExpectation,
  AlsEvidenceExpectation,
  AlsEvidenceFieldActual,
  AlsEvidenceFieldExpectation,
  AlsEvidenceFormActual,
  AlsEvidenceFormExpectation,
  AlsEvidenceGridActual,
  AlsEvidenceGridExpectation,
  AlsEvidenceMatrixActual,
  AlsEvidenceMatrixExpectation,
  AlsEvidenceMode,
  AlsEvidenceReport,
  AlsEvidenceSheetReport,
  AlsEvidenceSource,
} from './edc/rave/als-evidence-types.js';

export const name = 'ec-clinical-edc-build';
export const inject = ['tools', 'skills', 'userQuestions', 'clinicalKnowledge'];
/** Reported version follows the shipped package.json; a hardcoded copy drifts on every release. */
function readPackageVersion(): string {
  try {
    const manifest: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return typeof manifest === 'object' && manifest !== null && 'version' in manifest && typeof manifest.version === 'string'
      ? manifest.version
      : 'unknown';
  } catch {
    return 'unknown';
  }
}
export const EDC_BUILD_VERSION = readPackageVersion();

/** 统一知识库主题别名：取自随包 manifest 的 taxonomy.topics（数据驱动，工具描述按此提示，不在代码重复枚举）。 */
export const EDC_BUILD_UNIFIED_TOPICS: readonly string[] = (() => {
  try {
    const manifest = JSON.parse(readFileSync(new URL('../knowledge/manifest.json', import.meta.url), 'utf8')) as {
      taxonomy?: { topics?: unknown };
    };
    const topics = manifest?.taxonomy?.topics;
    return Array.isArray(topics) ? topics.filter((item): item is string => typeof item === 'string' && item.trim() !== '') : [];
  } catch {
    return [];
  }
})();

/** 产物内联回传上限：base64 字符数超过该阈值时不内联，返回 ALS_OUTPUT_TOO_LARGE 与摘要。默认 32MB。 */
let MAX_OUTPUT_BASE64 = 32 * 1024 * 1024;
/** 仅测试注入用：调整产物内联回传阈值（默认值不变）。 */
export function setAlsOutputLimitForTests(bytes: number): void {
  MAX_OUTPUT_BASE64 = bytes;
}

/** JSON 对象形参（visitFolderMap 等）→ Record；空/未提供 → undefined；非法 → 带 code 的 EdcBuildError。 */
function parseJsonObjectParam(value: string | undefined, invalidCode: string): Record<string, string> | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(normalized);
  } catch {
    throw new EdcBuildError(invalidCode, '参数不是合法 JSON 对象');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new EdcBuildError(invalidCode, '参数必须是 JSON 对象');
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof entry !== 'string') throw new EdcBuildError(invalidCode, `映射值必须是字符串：${key}`);
    result[key] = entry;
  }
  return result;
}

/** 读取属性；抛错（如 cordis 根上下文未 inject）时返回 undefined。 */
function safeGet(source: unknown, key: string): unknown {
  try {
    if (source === null || (typeof source !== 'object' && typeof source !== 'function')) return undefined;
    return (source as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** 从本次 Run 的知识工作进程读取器取运行上下文：只保留字符串字段（runId/roleId/roleVersion）。 */
function captureRuntimeOf(ctx: Context): CaptureRuntime {
  let reader: unknown;
  try {
    reader = ctx.get?.('clinicalWorkerKnowledge');
  } catch {
    reader = undefined;
  }
  const text = (key: 'runId' | 'roleId' | 'roleVersion'): string | undefined => {
    const value = safeGet(reader, key);
    return typeof value === 'string' && value.trim() ? value : undefined;
  };
  const runId = text('runId');
  const roleId = text('roleId');
  const roleVersion = text('roleVersion');
  return {
    ...(runId !== undefined ? { runId } : {}),
    ...(roleId !== undefined ? { roleId } : {}),
    ...(roleVersion !== undefined ? { roleVersion } : {}),
  };
}

/** Platform knowledge is installed independently; EDC Build does not own/close its service. */
export function apply(ctx: Context): void {
  const knowledge = ctx.clinicalKnowledge;
  const consumer = isClinicalConsumer(knowledge, EDC_BUILD_PLUGIN_ID);
  let seedState: { version: string; result: unknown } | { version: string; error: string } | { version: string; status: 'NOT_APPLICABLE' };
  if (consumer) {
    seedState = { version: EDC_BUILD_SEED_VERSION, status: 'NOT_APPLICABLE' };
  } else {
    // M2-01：注册本插件的知识智能体定义（随包发布锁定版本；卸载撤销注册并保留历史）。
    ctx.effect(() =>
      knowledge.registerAgentManifest(
        JSON.parse(readFileSync(new URL('../knowledge/manifest.json', import.meta.url), 'utf8')),
      ),
    );
    // Activation requires an installed suite; model JSON cannot register or replace validators.
    for (const suite of edcBuildValidatorSuites) ctx.effect(() => knowledge.registerValidator(EDC_BUILD_PLUGIN_ID, suite));
    // Seeds are SafeSeed abstractions only. Approval comes from the deployment-installed
    // clinicalKnowledgeSafetyChecker; the plugin passes no self-reported approval flag and never
    // builds its own checker. Without an installed checker importSeeds fails closed
    // (KNOWLEDGE_SAFETY_UNAVAILABLE): the failure is recorded in seedState, and plugin assembly
    // plus ordinary tools keep working.
    try {
      // V2.1：种子经验已迁移至统一知识库发布，不再写旧库 knowledge_revisions。
      seedState = { version: EDC_BUILD_SEED_VERSION, status: 'NOT_APPLICABLE' };
    } catch (error) {
      seedState = { version: EDC_BUILD_SEED_VERSION, error: error instanceof Error && /^KNOWLEDGE_[A-Z_]+$/.test(error.message)
        ? error.message : 'KNOWLEDGE_IMPORT_UNAVAILABLE' };
    }
  }
  // 智能体说明（EDC 构建师）：文本常量在 src/skill.ts；假 ctx 测试未提供 skills 时跳过注册。
  ctx.skills?.register({
    name: EDC_BUILD_SKILL_NAME,
    description: EDC_BUILD_SKILL_DESCRIPTION,
    content: EDC_BUILD_SKILL_CONTENT,
    source: 'bundled',
    invocation: { modelInvocable: true, userInvocable: true },
  });
  // 种子导入状态随每个工具结果回传（含失败原因），不再静默丢弃。
  const knowledgeState = async (task: 'compile' | 'reconcile' | 'benchmark', family: string) => ({
    seeds: seedState,
    review: consumer ? await reviewConsumerMethods(knowledge.review, task, family)
      : reviewMethods(() => ctx.get?.('clinicalWorkerKnowledge'), task, family),
  });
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
      return JSON.parse(JSON.stringify(await action())) as Envelope;
    } catch (error) {
      if (error instanceof Error && (error.name === 'AbortError' || ('code' in error && error.code === 'ASK_ABORTED'))) {
        // Cancellation goes through the host pipeline as a tool failure (standard §6.2).
        const cancelled = new Error('EDC_BUILD_OPERATION_CANCELLED');
        cancelled.name = 'AbortError';
        throw cancelled;
      }
      const code = errorCodeOf(error);
      if (code) return { ok: false, code, detail: error instanceof Error ? error.message : String(error) };
      // Infrastructure failures propagate verbatim so real diagnostics reach the host log.
      throw error;
    }
  };
  const string_type = { type: 'string' as const };
  ctx.tools.register(
    defineTool({
      name: 'edc_build_als_evidence_verify',
      description:
        '只读证据核对：真实 ALS 字节（Rave SpreadsheetML base64）↔ 用户提供的外部独立期望 JSON。'
        + '逐表输出 OID/五项计数与一致率、差异（超限截断并附总数）与未核项、实际与期望摘要；'
        + '外部期望来源未核，formalAcceptance=false，不得据此激活或作为正式验收；存在差异不报对账成功。不改任何文件。',
      parameters: {
        alsBase64: { ...string_type, required: true as const, description: '真实 ALS 字节的 base64 内容（SpreadsheetML）。' },
        expectationJson: { ...string_type, required: true as const, description: '用户提供的外部独立期望 JSON（不得由同一 ALS 字节自证；上限 2MiB）。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() => executeAlsEvidenceVerifyTool(args, exec.signal));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'edc_build_compile',
      description:
        '把 CRF Matrix 工作簿（xlsx base64）＋行级裁决（可选 JSON）＋参考 ALS（Rave SpreadsheetML base64）编译为 EDC 无关 BuildSpec，'
        + '经族适配器输出该族导入包（base64）与 sha256 摘要。未知族/未实现族 fail-closed；新建 OID 超 8 字符报 OID_TOO_LONG。生成物需业务审核。',
      parameters: {
        matrixBase64: { ...string_type, required: true as const, description: 'CRF Matrix 工作簿（xlsx）的 base64 内容。' },
        referenceAlsBase64: { ...string_type, required: true as const, description: '参考 ALS 的 base64 内容（该族适配器可解析的格式；裁决 M/C/X 的迁移来源）。' },
        edcFamily: { ...string_type, required: true as const, description: '目标 EDC 族 id/别名（九族之一；目前 rave 有实现）。' },
        logicMode: { type: 'string', enum: ['draft', 'full'], description: '草稿逻辑模式，缺省 draft。full=纯克隆（不应用草稿阶段规范）；参考库带逻辑层时拒绝（LOGIC_MIGRATION_NOT_IMPLEMENTED，迁移未实现）。' },
        rulings: { ...string_type, description: '行级裁决数组的 JSON（RowRuling[]；行号=MatrixRow.row）。' },
        project: { ...string_type, required: true as const, description: '项目代号（进入草稿命名）。' },
        draftVersion: { ...string_type, description: '草稿版本，缺省 1。' },
        date: { ...string_type, description: '草稿日期 yyyy-mm-dd 契约：不合契约报 DRAFT_META_INVALID；未提供则 DraftName 留空并在 notes 说明。' },
        visitFolderMap: { ...string_type, description: '可选 JSON 对象字符串：访视列名→已存在于参考库 Folders 的夹 OID；仅供新表单落位（缺映射报 VISIT_FOLDER_MAPPING_MISSING）。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(async () => {
          const matrixBuffer = decodeInput(args.matrixBase64, 'MATRIX_INPUT_TOO_LARGE');
          const alsBuffer = decodeInput(args.referenceAlsBase64, 'ALS_INPUT_TOO_LARGE');
          const adapter = edcBuildAdapterFor(args.edcFamily);
          const matrix = await parseMatrix(matrixBuffer);
          let rulingsValue: unknown;
          if (args.rulings !== undefined && args.rulings.trim() !== '') {
            try {
              rulingsValue = JSON.parse(args.rulings);
            } catch {
              throw new EdcBuildError('RULINGS_JSON_INVALID', '裁决参数不是合法 JSON');
            }
          }
          const reference = await adapter.parseTemplate(alsBuffer);
          // G1：full 守卫在内核（LOGIC_MIGRATION_NOT_IMPLEMENTED），工具入口只透传。
          // 失败返回也带已知信息：解析已成功时附 reference.parseNotes（拿不到就不放）。
          let spec;
          let emitted;
          try {
            spec = compile(matrix.rows, rulingsValue, reference, {
              project: args.project,
              logicMode: args.logicMode ?? 'draft',
              edcFamily: adapter.familyId,
              draftVersion: args.draftVersion,
              date: args.date,
              visitFolderMap: parseJsonObjectParam(args.visitFolderMap, 'VISIT_FOLDER_MAP_INVALID'),
            });
            emitted = await adapter.emit(spec);
          } catch (error) {
            if (error instanceof EdcBuildError) {
              return { ok: false, code: error.code, detail: error.message, parseNotes: reference.parseNotes ?? [] };
            }
            throw error;
          }
          const alsBase64 = emitted.toString('base64');
          const sha256 = createHash('sha256').update(emitted).digest('hex');
          const summary = {
            project: spec.project,
            draftName: spec.draftName,
            logicMode: spec.logicMode,
            edcFamily: spec.edcFamily,
            specSummary: {
              forms: spec.forms.length,
              fields: spec.forms.reduce((n, form) => n + form.fields.length, 0),
              folders: spec.folders.length,
              dictionaries: spec.dictionaries.length,
              matrices: spec.matrices.map((entry) => entry.oid),
            },
            sha256,
            counts: { matrixRows: matrix.rows.length, rulings: rulingsValue === undefined ? 0 : (rulingsValue as unknown[]).length },
            notes: spec.notes ?? [],
            parseNotes: reference.parseNotes ?? [],
            knowledge: await knowledgeState('compile', adapter.familyId),
          };
          // 产物超阈值不内联：返回摘要与定位码，不撑爆上下文。
          if (alsBase64.length > MAX_OUTPUT_BASE64) {
            return { ok: false, code: 'ALS_OUTPUT_TOO_LARGE', detail: `构建产物 base64 ${alsBase64.length} 字符，超出 ${MAX_OUTPUT_BASE64} 内联回传上限`, ...summary };
          }
          return { ok: true, alsBase64, notice: '构建产物为结构草稿，进入目标 EDC 前需业务审核。', ...summary };
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'edc_build_reconcile',
      description:
        '对账：CRF Matrix 声明的预期 BuildSpec ↔ 已构建 ALS 的 BuildSpec 逐行（逐表单）比对，'
        + '返回 same/declared/mismatch 计数与逐行差异。不改动任何文件，纯只读比对。',
      parameters: {
        matrixBase64: { ...string_type, required: true as const, description: 'CRF Matrix 工作簿（xlsx）的 base64 内容。' },
        alsBase64: { ...string_type, required: true as const, description: '已构建 ALS 的 base64 内容（该族适配器可解析）。' },
        referenceAlsBase64: { ...string_type, description: '可选：参考 ALS（该族适配器可解析）。提供时 expected=对参考库做结构层编译＋草稿阶段的结构类规范（K2/K3/K4/K5/K7），不含逻辑层与草稿元数据；未提供时整表迁移行按产物自比（selfCompared 单列）。' },
        edcFamily: { ...string_type, required: true as const, description: 'EDC 族 id/别名（两侧同族）。' },
        rulings: { ...string_type, description: '可选行级裁决数组的 JSON（RowRuling[]）；未声明的行按 kind=M 整表迁移。' },
        visitFolderMap: { ...string_type, description: '可选 JSON 对象字符串：访视列名→夹 OID；仅供 expected 编译中新表单落位。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(async () => {
          const matrixBuffer = decodeInput(args.matrixBase64, 'MATRIX_INPUT_TOO_LARGE');
          const alsBuffer = decodeInput(args.alsBase64, 'ALS_INPUT_TOO_LARGE');
          const adapter = edcBuildAdapterFor(args.edcFamily);
          const matrix = await parseMatrix(matrixBuffer);
          let rulingsValue: unknown;
          if (args.rulings !== undefined && args.rulings.trim() !== '') {
            try {
              rulingsValue = JSON.parse(args.rulings);
            } catch {
              throw new EdcBuildError('RULINGS_JSON_INVALID', '裁决参数不是合法 JSON');
            }
          }
          const referenceProvided = Boolean(args.referenceAlsBase64?.trim());
          const reference = referenceProvided ? await adapter.parseTemplate(decodeInput(args.referenceAlsBase64!, 'REFERENCE_INPUT_TOO_LARGE')) : null;
          const actual = await adapter.parseTemplate(alsBuffer);
          // G3：对账 expected 只走结构层编译（不涉及逻辑层、不经任何会丢逻辑的路径）。
          // 提供参考库时叠加草稿阶段的结构类规范（K2/K3/K4/K5/K7），不含逻辑层与草稿元数据。
          // 失败返回也带两侧 parseNotes（拿不到就不放）。
          let expected;
          try {
            expected = reference
              ? compile(matrix.rows, rulingsValue, reference, {
                project: reference.project || actual.project || 'UNSPECIFIED',
                logicMode: 'draft',
                edcFamily: adapter.familyId,
                date: undefined,
                conventionsOnly: ['pretext-only', 'conventional-controls', 'other-paired', 'two-matrices', 'conventional-structure'],
                visitFolderMap: parseJsonObjectParam(args.visitFolderMap, 'VISIT_FOLDER_MAP_INVALID'),
              })
              : compile(matrix.rows, rulingsValue, actual, {
                project: actual.project || 'UNSPECIFIED',
                logicMode: actual.logicMode,
                edcFamily: adapter.familyId,
                draftVersion: actual.draftMeta.draftVersion || undefined,
                date: undefined,
                structural: true,
              });
          } catch (error) {
            if (error instanceof EdcBuildError) {
              return {
                ok: false, code: error.code, detail: error.message,
                parseNotes: { actual: actual.parseNotes ?? [], reference: reference?.parseNotes ?? [] },
              };
            }
            throw error;
          }
          const rowByOid: Record<string, number> = {};
          for (const row of matrix.rows) {
            const oid = row.formOid || deriveOid(row);
            if (!(oid in rowByOid)) rowByOid[oid] = row.row;
          }
          const result = reconcile(expected, actual, rowByOid, { droppedRows: droppedRows(normalizeRulings(rulingsValue)) });
          const rowsDetail = result.rowsDetail.slice(0, 1000);
          const selfCompared = referenceProvided ? 0 : result.same;
          return {
            ok: true,
            rows: result.rows,
            same: result.same,
            declared: result.declared,
            mismatch: result.mismatch,
            selfCompared,
            sectionDiffs: result.sectionDiffs,
            compared: result.compared,
            notCompared: result.notCompared,
            rowsDetail,
            parseNotes: { actual: actual.parseNotes ?? [], reference: reference?.parseNotes ?? [] },
            knowledge: await knowledgeState('reconcile', adapter.familyId),
            ...(!referenceProvided ? { notice: '未提供参考库：整表迁移行按产物自比，无法发现属性漂移。' } : {}),
            ...(result.rowsDetail.length > rowsDetail.length ? { notice2: `差异明细超 1000 行，仅返回前 1000 行（共 ${result.rowsDetail.length} 行）。` } : {}),
          };
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'edc_build_benchmark',
      description:
        '基准比对：两个已解析 ALS（该族适配器可解析的 base64）按维度表做处理方式对比（每维输出规范 K 编号'
        + '与两侧类别串，类别相等即一致；维度表可整表替换），返回 consistencyRate、dimensions 与 residuals。'
        + '残差是人工评审输入，不是对错裁决。',
      parameters: {
        alsBase64: { ...string_type, required: true as const, description: '当前 ALS 的 base64 内容。' },
        baselineBase64: { ...string_type, required: true as const, description: '基线 ALS 的 base64 内容。' },
        edcFamily: { ...string_type, required: true as const, description: 'EDC 族 id/别名（两侧同族）。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(async () => {
          const alsBuffer = decodeInput(args.alsBase64, 'ALS_INPUT_TOO_LARGE');
          const baselineBuffer = decodeInput(args.baselineBase64, 'BASELINE_INPUT_TOO_LARGE');
          const adapter = edcBuildAdapterFor(args.edcFamily);
          const current = await adapter.parseTemplate(alsBuffer);
          const baseline = await adapter.parseTemplate(baselineBuffer);
          const result = benchmark(current, baseline);
          return {
            ok: true,
            consistencyRate: result.consistencyRate,
            dimensions: result.dimensions,
            residuals: result.residuals,
            parseNotes: { current: current.parseNotes ?? [], baseline: baseline.parseNotes ?? [] },
            knowledge: await knowledgeState('benchmark', adapter.familyId),
          };
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'edc_build_als_diff',
      description:
        'AI 库设计对照人工 ALS：baseline（人工基线）与 generated（AI 生成）各可为 base64 字符串或工作目录内真实文件路径'
        + '（路径解析后必须位于进程工作目录或其子目录内）；逐层比对并落盘差异集 manifest、逐条差异 NDJSON、'
        + '归因模板与完整对照差异 Excel，返回 12 项指标与产物路径。',
      parameters: {
        roundId: { ...string_type, required: true as const, description: '轮次 ID（如 R1）。' },
        runId: { ...string_type, description: '本轮 Run ID；缺省取本次 Run 的真实 runId。' },
        baseline: { ...string_type, required: true as const, description: '人工基线 ALS：base64 字符串，或工作目录内真实文件路径。' },
        generated: { ...string_type, required: true as const, description: 'AI 生成的库设计 ALS：base64 字符串，或工作目录内真实文件路径。' },
        outDir: { ...string_type, required: true as const, description: '产物输出目录（不存在则创建）。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() => executeAlsDiffTool(args, captureRuntimeOf(ctx).runId));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'edc_build_from_design',
      description:
        '设计 JSON（project/edcFamily/folders/forms/fields/dictionaries）→ Rave SpreadsheetML 草稿（base64 + sha256 + draftName + 摘要与告警）。'
        + 'outDir 可选：给出时落盘到 outDir/edc-build/<draftName>.xml 并在返回中带 filePath。生成物需业务审核。',
      parameters: {
        design: {
          type: 'object',
          additionalProperties: true as const,
          required: true as const,
          description: '设计 JSON 对象（形状见 src/kernel/design-compile/types.ts 的 DesignInput）。',
        },
        outDir: { ...string_type, description: '可选输出目录；给定时草稿写入 outDir/edc-build/<draftName>.xml。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() => executeFromDesignTool(args));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'edc_build_als_normalize',
      description:
        '任意格式 ALS 工作簿（SpreadsheetML 或 Rave 导出 xlsx；base64 字符串或工作目录内真实文件路径）→ 规范化为 Rave SpreadsheetML 草稿'
        + '（base64 + sha256 + draftName + 摘要与告警）。outDir 可选：给出时落盘到 outDir/edc-build/<draftName>.xml 并返回 filePath。',
      parameters: {
        workbook: { ...string_type, required: true as const, description: '待规范化 ALS：base64 字符串，或工作目录内真实文件路径。' },
        outDir: { ...string_type, description: '可选输出目录；给定时草稿写入 outDir/edc-build/<draftName>.xml。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() => executeAlsNormalizeTool(args));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'edc_build_attribute_round',
      description:
        '对一轮 ALS 对照差异逐条归因（三分账）：读取 round-<roundId>-attribution.template.json / diff.json / items.ndjson，'
        + '每条按 id 归入 t1/t2/t3/templateDrift/pluginDefect/unclassified；id 必须覆盖模板全部条目且不重复，'
        + '非 unclassified 的 reason 去空白不少于 10 字符。写出 round-<roundId>-attribution.json；'
        + 't2 条目数大于 0 时另生成只含 T2 的子差异集（round-<roundId>-diff.t2.json 与 round-<roundId>-items.t2.ndjson）'
        + '并用沉淀合同校验逻辑自检。',
      parameters: {
        roundId: { ...string_type, required: true as const, description: '轮次 ID（与对照产出的 roundId 一致，如 R1）。' },
        runId: { ...string_type, description: '本轮 Run ID；缺省取本次 Run 的真实 runId。' },
        directory: { ...string_type, required: true as const, description: '工作目录路径；对照产物必须落在该目录内。' },
        attribution: {
          type: 'array',
          required: true as const,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              class: { type: 'string', enum: ['t1', 't2', 't3', 'templateDrift', 'pluginDefect', 'unclassified'] },
              reason: { type: 'string' },
            },
          },
          description: '逐条归因：每项 {id, class, reason}；id 必须恰好覆盖模板条目一次。',
        },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() => executeAttributeRoundTool(args, captureRuntimeOf(ctx).runId));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'edc_build_als_dictionary_rebind',
      description:
        'ALS 共享字典「新建 + 部分引用重绑」：只为变更字段新建字典条目并重绑其引用，禁止改写/删除共享旧条目；'
        + '未变更字段绑定、引用计数与旧条目摘要保持不变（报告附证据）。alsBase64 为 Rave SpreadsheetML；'
        + 'patchJson 为 {changedFields:[FieldOID], newEntries:[{entryId,values:[CodedData]}], rebind:{FieldOID→新entryId}}。'
        + '开关 EDC_ALS_PARTIAL_REBIND_V1 默认关：关闭时 fail-closed 拒绝，不改任何文件。生成物需业务审核。',
      parameters: {
        alsBase64: { ...string_type, required: true as const, description: '当前 ALS 的 base64 内容（SpreadsheetML）。' },
        patchJson: { ...string_type, required: true as const, description: '部分重绑补丁 JSON（changedFields/newEntries/rebind）。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() => {
          if (!edcAlsPartialRebindEnabled()) {
            return {
              ok: false,
              code: 'EDC_ALS_PARTIAL_REBIND_DISABLED',
              detail: `开关 ${EDC_ALS_PARTIAL_REBIND_FLAG} 未开启：不执行共享字典重绑；旧构建/对账路径不受影响。`,
            };
          }
          const alsBuffer = decodeInput(args.alsBase64, 'ALS_INPUT_TOO_LARGE');
          let patch: AlsPartialRebindPatch;
          try {
            patch = JSON.parse(args.patchJson) as AlsPartialRebindPatch;
          } catch {
            throw new EdcBuildError('ALS_REBIND_PATCH_INVALID', 'patchJson 不是合法 JSON');
          }
          const sheets = parseSpreadsheetML(alsBuffer);
          const { sheets: nextSheets, report } = applyAlsPartialRebind({ sheets, patch });
          const emitted = emitSpreadsheetML(nextSheets);
          return {
            ok: true,
            alsBase64: emitted.toString('base64'),
            sha256: createHash('sha256').update(emitted).digest('hex'),
            report,
            notice: '共享字典部分重绑产物：共享旧条目与未变更字段保持原样（摘要/引用计数见 report）；进入目标 EDC 前需业务审核。',
          };
        });
      },
    }),
  );
  if (!consumer) {
    ctx.tools.register(
      defineTool({
        name: 'edc_build_knowledge_capture',
        description:
          '把本轮 ALS 对照差异中逐条确认为可迁移经验（T2）的条目直接沉淀到统一知识库（shared 作用域、AUTO_INGEST 来源）。'
          + '同一幂等键（idempotencyKey）重复提交幂等返回既有条目，不新增修订。'
          + '必带 directory+diffManifestPath 指向本轮 edc_build_als_diff 产出的 edc-build-round-diff 差异集 manifest；'
          + '基线必须是平台已登记的 edc-build 模板，差异为 0、非全 T2 归因、逐条证据不符或角色推理校验未通过（如照抄参考原文）一律拒绝。'
          + '抽象只接受安全六字段（applicability/method/validationStrategy/limitations/syntheticCases/version）与 title/topics；'
          + '正文去项目化，禁止项目正文、本机路径、联系方式、证件号、工具输出原文与项目代号——平台卫生检查拒绝时只回报类别计数。'
          + 'title 与 topics 均必填：title 为 1–200 字符内容化标题；topics 为 edc-build 统一主题别名数组（非空），未知主题整条拒绝。'
          + '成功返回 {status:"DELIVERED", knowledgeId, revision, contentDigest, duplicate}：knowledgeId@revision 即统一库条目引用。',
        parameters: {
          projectId: { ...string_type, required: true as const, description: '平台项目 UUID（不是项目名/代号）。' },
          directory: { ...string_type, required: true as const, description: '工作目录路径；差异集 manifest 必须落在此目录内。' },
          diffManifestPath: { ...string_type, required: true as const, description: '本轮差异集 manifest 路径（相对 directory）：edc_build_als_diff 产出的 round-<roundId>-diff.json。' },
          schemaVersion: { type: 'number', required: true as const, enum: [1], description: '固定 1：安全抽象捕获合同版本。' },
          idempotencyKey: { ...string_type, required: true as const, description: 'UUIDv4 幂等键；同键重复提交幂等返回。' },
          applicability: { type: 'array', items: { type: 'string' }, required: true as const, description: '适用前提 1–16 条（每条≤512 字符），只写通用判据。' },
          method: { ...string_type, required: true as const, description: '方法正文（去项目化的通用判据，≤4096 字符）。' },
          validationStrategy: { ...string_type, required: true as const, description: '可由已安装验证器复现的窄声明（≤512 字符）。' },
          limitations: { type: 'array', items: { type: 'string' }, required: true as const, description: '不适用边界 1–16 条（每条≤512 字符）。' },
          syntheticCases: {
            type: 'array',
            required: true as const,
            description: '至少一个合成案例 {input,expected}（≤16 个）；只用合成字面量，不含真实数据。',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { input: { type: 'string' }, expected: { type: 'string' } },
            },
          },
          version: { ...string_type, required: true as const, description: '语义化版本 x.y.z。' },
          title: { ...string_type, required: true as const, description: '必填：1–200 字符内容化标题（去项目化）。' },
          topics: {
            type: 'array',
            items: { type: 'string' },
            required: true as const,
            description: `必填统一主题别名数组（非空、去重）；edc-build 可用值：${EDC_BUILD_UNIFIED_TOPICS.join('、') || 'standards、edc-build、database-design、als、convention、parsing'}（也可用统一主题 id）。未知主题整条拒绝。`,
          },
          cardMeta: { type: 'object', additionalProperties: true, description: '可选判定卡元数据（封闭键校验在平台服务层执行）。' },
          roleId: {
            ...string_type,
            description: '可选；缺省取本次 Run 绑定的处理岗位（带入平台安全捕获 context，不进入抽象正文）。',
          },
          scenario: {
            ...string_type,
            description: '可选：场景标识（带入平台安全捕获 context，不进入抽象正文）。',
          },
        },
        output,
        async execute(args, exec) {
          exec.signal.throwIfAborted();
          return run(() => executeKnowledgeCaptureTool(args, knowledge as unknown as CaptureKnowledge, captureRuntimeOf(ctx)));
        },
      }),
    );
  }
}
