/** EDC 构建插件入口：只接线（inject/apply/注册种子与验证器/注册三工具），不含业务逻辑。
 *  业务逻辑在 src/kernel（编译/对账/经验/基准）与 src/edc（族适配器）。 */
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
import { edcBuildSeeds, EDC_BUILD_PLUGIN_ID, EDC_BUILD_SEED_VERSION } from './knowledge-seeds.js';
import { reviewMethods, reviewConsumerMethods } from './review-methods.js';
import { edcBuildValidatorSuites } from './knowledge-validators.js';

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
      seedState = {
        version: EDC_BUILD_SEED_VERSION,
        result: knowledge.importSeeds(EDC_BUILD_PLUGIN_ID, EDC_BUILD_SEED_VERSION, edcBuildSeeds),
      };
    } catch (error) {
      seedState = { version: EDC_BUILD_SEED_VERSION, error: error instanceof Error && /^KNOWLEDGE_[A-Z_]+$/.test(error.message)
        ? error.message : 'KNOWLEDGE_IMPORT_UNAVAILABLE' };
    }
  }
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
}
