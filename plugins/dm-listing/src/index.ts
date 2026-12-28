/** Clinical domain contributions. No global tool restrictions or model-provider overrides. */
import type { Context } from '@deepseek-ai/cordis';
import { defineTool, type InferValue } from '@deepseek-ai/dsh-tools';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-skill';
import type {} from '@deepseek-ai/dsh-user-questions';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertAllowedWorkspaceRoot } from './path-boundary.js';
const string_type = { type: 'string' as const };
import { createHash } from 'node:crypto';
import {
  listingRunBindingViolation,
  listingRunIdOf,
  listingSessionOf,
  type ListingRunBinding,
} from './source-guard.js';
/** REV-DSH r6-C6 CR01/CR02：服务端实读绑定按「会话对象(WeakMap) × 真实 run(ctx.clinicalKnowledge.runId)」
 *  有界记录：每会话只保留当前 run 的实读，最多 MAX_RUN_BINDINGS 个版本（超出淘汰最旧）；
 *  不再使用 callId/rootCallId（宿主 pipeline.js:109 每次调用 rootCallId=callId，不是 run）。
 *  切换 run / 换 session / 换 sheet / 版本不符 / 缺 run 源一律 fail-closed。 */
const MAX_BINDING_BUCKETS = 16;
const MAX_SHEETS_PER_BUCKET = 8;
interface ListingBindingState {
  runId: string;
  /** 版本(实读摘要) → sheetKey → 绑定：同内容不同 sheet 各自成桶、互不覆盖（CR02 r7-C7）。 */
  bindings: Map<string, Map<string, ListingRunBinding>>;
}
const sessionSourceBindings = new WeakMap<object, ListingBindingState>();
const readSheetBindingsOf = (
  exec: ToolExecution | undefined,
  runId: string | null,
): Map<string, Map<string, ListingRunBinding>> | null => {
  const session = listingSessionOf(exec);
  if (!session || !runId) return null;
  let state = sessionSourceBindings.get(session);
  if (!state || state.runId !== runId) {
    state = { runId, bindings: new Map() };
    sessionSourceBindings.set(session, state);
  }
  return state.bindings;
};
const existingRunBindingsOf = (
  exec: ToolExecution | undefined,
  runId: string | null,
): Map<string, Map<string, ListingRunBinding>> | undefined => {
  const session = listingSessionOf(exec);
  if (!session || !runId) return undefined;
  const state = sessionSourceBindings.get(session);
  return state && state.runId === runId ? state.bindings : undefined;
};
import { ListingService, type Item } from './service.js';
import { probeRuntime, type RuntimeSpec } from './runner.js';
import { clinicalMethods, listingWorkflow, scenario, SCENARIOS, KNOWLEDGE_VERSION, profiles } from './knowledge.js';
import { pkCommonMethods, pkBeMethods, pkSadMadMethods } from './pk-methods.js';
import { scanProject, readProjectWorksheet, readProjectArtifact } from './project.js';
import { resolveRuntime, describeDataset } from './datasets.js';
import { overviewProject, readWorkflowSheet, describeWorkflowDataset } from './workflow.js';
import { ListingError } from './workbook.js';
import {
  listingSourceCaseIntakeViolation,
  PLUGIN_SOURCE_CASE_GATE_FLAG,
  pluginSourceCaseGateEnabled,
  validateListingSourceGuard,
  type ListingGuardCore,
  type ListingGuardReference,
  type ListingSourceCase,
} from './source-guard.js';
import { TaskStore } from './storage.js';
import { manualMethods, MANUAL_METHODS_VERSION, suggestManualColumnRoles } from './manual-methods.js';
import { scenarioMethodSkill, METHOD_TOPICS, type MethodTopic } from './scenario-methods.js';
import {
  listingSeeds,
  listingKnowledgeContribution,
  LISTING_PLUGIN_ID,
  LISTING_SEED_VERSION,
} from './knowledge-seeds.js';
import { listingMethodSuites } from './knowledge-validators.js';
import type { SafeCaptureInput } from '@ec-clinical/platform-knowledge/safety';
import { isClinicalConsumer, searchPluginPinned } from '@ec-clinical/platform-knowledge/cordis';

export const name = 'ec-clinical-dm-listing';
export const inject = ['tools', 'skills', 'userQuestions', 'clinicalKnowledge'];
/** P-01：目录读取工具的 directory 由模型给出；入口逐次校验部署白名单（DM_WORKSPACE_ROOTS），
 *  返回规范化真实路径供下游沿用既有 root 边界检查。无白名单默认拒（fail-closed）。
 *  用 realpathSync（而非 fs/promises realpath）归一：两者在 Windows 上对同一目录可能分别
 *  返回长/短（8.3）路径，字符串比对必须与白名单登记口径一致。 */
const guardedDirectory = async (directory: string): Promise<string> => {
  const root = realpathSync(resolve(directory));
  assertAllowedWorkspaceRoot(root);
  return root;
};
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
export const LISTING_PLUGIN_VERSION = readPackageVersion();
/** 统一知识库主题别名：取自随包 manifest 的 taxonomy.topics（数据驱动，工具描述按此提示，不在代码重复枚举）。 */
export const LISTING_UNIFIED_TOPICS: readonly string[] = (() => {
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
/** 交互式捕获只接受安全抽象六字段、幂等键、内容化标题/主题与项目作用域。 */
const SAFE_CAPTURE_KEYS = new Set([
  'schemaVersion', 'idempotencyKey', 'applicability', 'method', 'validationStrategy', 'limitations', 'syntheticCases', 'version',
  // 项目作用域是 schema 强制键，必须放行；缺失由服务层显式拒绝。
  'projectId',
  // 统一库沉淀输入合同：title 与 topics 必填，cardMeta 可选（封闭键校验在平台服务层执行）。
  'title', 'topics', 'cardMeta',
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
  projectId: string;
  title: string;
  topics: string[];
  cardMeta?: unknown;
}
function safeCaptureInput(args: SafeCaptureArgs): SafeCaptureInput {
  if (args.schemaVersion !== 1 || Object.keys(args).some((key) => !SAFE_CAPTURE_KEYS.has(key)))
    throw new ListingError('KNOWLEDGE_SAFE_SHAPE_INVALID');
  if (typeof args.projectId !== 'string' || !args.projectId.trim())
    throw new ListingError('KNOWLEDGE_SAFE_SHAPE_INVALID');
  if (typeof args.title !== 'string' || !args.title.trim() || args.title.trim().length > 200)
    throw new ListingError('KNOWLEDGE_SAFE_SHAPE_INVALID');
  if (!Array.isArray(args.topics) || !args.topics.length || args.topics.some((t) => typeof t !== 'string' || !t.trim()))
    throw new ListingError('KNOWLEDGE_SAFE_SHAPE_INVALID');
  if (args.cardMeta !== undefined
      && (!args.cardMeta || typeof args.cardMeta !== 'object' || Array.isArray(args.cardMeta)))
    throw new ListingError('KNOWLEDGE_SAFE_SHAPE_INVALID');
  const syntheticCases = args.syntheticCases.map((item) => {
    const input = item?.input,
      expected = item?.expected;
    if (typeof input !== 'string' || typeof expected !== 'string') throw new ListingError('KNOWLEDGE_SAFE_SHAPE_INVALID');
    return { input, expected };
  });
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
/** Platform knowledge is installed independently; Listing does not own/close its service. */
export function apply(ctx: Context): void {
  const knowledge = ctx.clinicalKnowledge;
  const consumer = isClinicalConsumer(knowledge, LISTING_PLUGIN_ID);
  const productionCapture = process.env.NODE_ENV === 'production';
  let seedState: { version: string; result: unknown } | { version: string; error: string } | { version: string; status: 'NOT_APPLICABLE' };
  if (consumer) {
    seedState = { version: LISTING_SEED_VERSION, status: 'NOT_APPLICABLE' };
  } else {
    const unregister = knowledge.registerContribution(listingKnowledgeContribution);
    ctx.effect(() => unregister);
    // M2-01：注册本插件的知识智能体定义（随包发布锁定版本；卸载撤销注册并保留历史）。
    ctx.effect(() =>
      knowledge.registerAgentManifest(
        JSON.parse(readFileSync(new URL('../knowledge/manifest.json', import.meta.url), 'utf8')),
      ),
    );
    // Activation requires an installed suite; model JSON cannot register or replace validators.
    for (const suite of listingMethodSuites) ctx.effect(() => knowledge.registerValidator(LISTING_PLUGIN_ID, suite));
    // Seeds are SafeSeed abstractions only. Approval comes from the deployment-installed
    // clinicalKnowledgeSafetyChecker; the plugin passes no self-reported approval flag and never
    // builds its own checker. Without an installed checker importSeeds fails closed
    // (KNOWLEDGE_SAFETY_UNAVAILABLE): the failure is recorded in seedState, and plugin assembly
    // plus ordinary tools keep working.
    try {
      // V2.1：种子经验已迁移至统一知识库发布，不再写旧库 knowledge_revisions。
      seedState = { version: LISTING_SEED_VERSION, status: 'NOT_APPLICABLE' };
    } catch (error) {
      seedState = { version: LISTING_SEED_VERSION, error: error instanceof Error ? error.message : 'UNKNOWN' };
    }
  }
  const sessions = new Map<object, ListingService>();
  const root = resolve(process.env.DSH_HOME ?? '.runtime/dsh-home', 'dm-listing-synthetic');
  ctx.effect(() => () => {
    for (const instance of sessions.values()) instance.close();
    sessions.clear();
  });
  const service = (exec: ToolExecution): ListingService => {
    if (!exec.agent) throw new ListingError('LIVE_AGENT_REQUIRED');
    const key = exec.agent.session;
    let s = sessions.get(key);
    if (!s) {
      s = new ListingService(root, String(exec.agent.session.header.id));
      sessions.set(key, s);
    }
    return s;
  };
  for (const [skillName, description, content] of [
    ['clinical-dm-methods', '临床 DM 共通知识：需求追溯、关联、日期、合成验证及原始 data 边界。', clinicalMethods],
    ['dm-listing', 'Medical / Manual / Report / PK Listing：自主理解 spec、生成 R、合成测试和交付。', listingWorkflow],
    [
      'dm-listing-manual-methods',
      'Manual/Medical成功纠错：spec逐列职责、范围/行/列/输出、重复标记、连接展开与服务器R交付。',
      manualMethods,
    ],
    [
      'dm-listing-scenario-methods',
      '三项目成功纠错经验：Manual/Medical、PK BE、PK SAD/MAD及spec/ALS/SAS识别和执行修复。',
      scenarioMethodSkill,
    ],
  ])
    ctx.skills.register({
      name: skillName,
      description,
      content,
      source: 'bundled',
      invocation: { modelInvocable: true, userInvocable: true },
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
        const cancelled = new Error('LISTING_OPERATION_CANCELLED');
        cancelled.name = 'AbortError';
        throw cancelled;
      }
      if (error instanceof ListingError) return { ok: false, code: error.code, detail: error.message };
      // Infrastructure failures propagate verbatim so real diagnostics reach the host log.
      throw error;
    }
  };
  const id = {
    type: 'string' as const,
    required: true as const,
    description: '当前会话的内置合成工作区 ID，不是文件路径。',
  };
  ctx.tools.register(
    defineTool({
      name: 'dm_listing_manual_methods',
      description:
        '获取Manual/Medical通用成功纠错方法。可选headersJson返回全部原始标题与非强制语义线索；不丢未知列，不执行或替代AI需求理解。',
      parameters: {
        headersJson: { type: 'string', description: '可选标题字符串数组JSON；只提供导航，不设固定schema。' },
        runId: { type: 'string' as const, required: true as const, description: '当前 Run 的 ID（必填）：按该 Run 绑定快照检索（只含 ACTIVE）。省略即拒绝，不提供活库回落。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(async () => {
          let headers: unknown = [];
          if (args.headersJson) {
            if (args.headersJson.length > 200000) throw new ListingError('HEADERS_TOO_LARGE');
            headers = JSON.parse(args.headersJson);
          }
          if (!Array.isArray(headers) || headers.some((h) => typeof h !== 'string'))
            throw new ListingError('HEADERS_INVALID');
          const base = {
            version: MANUAL_METHODS_VERSION,
            source: 'platform-knowledge',
            columnHints: suggestManualColumnRoles(headers),
            authoritative: false,
          };
          // H02-05/REG-06：受管消费必须 runId。省略/空白一律结构化拒绝（retrieval=NONE），不回落活库——
          // 活库集合未冻结，正式任务用它等于绕开 Run 绑定。
          const runId = typeof args.runId === 'string' ? args.runId.trim() : '';
          if (!runId) {
            return {
              ...base,
              retrieval: 'NONE',
              ok: false,
              code: 'KNOWLEDGE_RUN_ID_REQUIRED',
              detail: '受管消费必须携带当前 Run 的 runId；本工具不提供活库回落。',
            };
          }
          try {
            return {
              ...base,
              retrieval: 'PINNED_SNAPSHOT',
              ...await searchPluginPinned(
                ctx,
                { pluginId: LISTING_PLUGIN_ID },
                runId,
                { states: ['ACTIVE'], topics: ['manual'], limit: 100 },
                'manual',
              ),
              notice: 'Run 绑定固定集合（只含 ACTIVE 已发布知识）；候选不进入 Run 检索，评审走授权通道。',
            };
          } catch (error) {
            const message = error instanceof Error ? error.message : '';
            if (/^KNOWLEDGE_[A-Z_]+$/.test(message)) {
              return {
                ...base,
                retrieval: 'PINNED_SNAPSHOT',
                ok: false,
                code: message,
                detail: 'Run 绑定不可用：请使用该 Run 的真实 runId；不回落活库。',
              };
            }
            throw error;
          }
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_listing_scenario_methods',
      description:
        '按需检索已交付Manual、PK BE、PK SAD/MAD的通用成功纠错方法。Medical复用Manual；方法不替代当前项目需求，不加载旧业务答案。',
      parameters: {
        topic: { type: 'string', required: true, enum: [...METHOD_TOPICS] },
        runId: { type: 'string' as const, required: true as const, description: '当前 Run 的 ID（必填）：按该 Run 绑定快照检索（只含 ACTIVE）。省略即拒绝，不提供活库回落。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(async () => {
          const scenarioName: Record<MethodTopic, string | undefined> = {
            intake: undefined,
            manual: 'manual',
            medical: 'medical',
            pk: 'pk',
            'pk-be': 'be',
            'pk-sad-mad': 'sad-mad',
          };
          const topic = args.topic as MethodTopic;
          const topics =
            topic === 'intake'
              ? ['intake']
              : topic === 'pk-be'
                ? ['pk', 'pk-be']
                : topic === 'pk-sad-mad'
                  ? ['pk', 'pk-sad-mad']
                  : topic === 'pk'
                    ? ['pk']
                    : [topic];
          // H02-05/REG-06：受管消费必须 runId。省略/空白一律结构化拒绝（retrieval=NONE），不回落活库。
          const runId = typeof args.runId === 'string' ? args.runId.trim() : '';
          if (!runId) {
            return {
              source: 'platform-knowledge',
              seedVersion: LISTING_SEED_VERSION,
              retrieval: 'NONE',
              ok: false,
              code: 'KNOWLEDGE_RUN_ID_REQUIRED',
              detail: '受管消费必须携带当前 Run 的 runId；本工具不提供活库回落。',
            };
          }
          try {
            return {
              source: 'platform-knowledge',
              retrieval: 'PINNED_SNAPSHOT',
              seedVersion: LISTING_SEED_VERSION,
              ...await searchPluginPinned(
                ctx,
                { pluginId: LISTING_PLUGIN_ID },
                runId,
                { states: ['ACTIVE'], topics, limit: 100 },
                scenarioName[topic],
              ),
              notice: 'Run 绑定固定集合（只含 ACTIVE 已发布知识）；候选不进入 Run 检索，评审走授权通道。',
            };
          } catch (error) {
            const message = error instanceof Error ? error.message : '';
            if (/^KNOWLEDGE_[A-Z_]+$/.test(message)) {
              return {
                source: 'platform-knowledge',
                retrieval: 'PINNED_SNAPSHOT',
                ok: false,
                code: message,
                detail: 'Run 绑定不可用：请使用该 Run 的真实 runId；不回落活库。',
              };
            }
            throw error;
          }
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_listing_scan_project',
      description: '扫描本地项目目录：文件清单、摘要、spec/ALS/数据候选证据。只读；分页限制明确返回。',
      parameters: { directory: { ...string_type, required: true } },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        // P-01：directory 由模型给出，逐次校验部署白名单（DM_WORKSPACE_ROOTS），无白名单默认拒。
        return run(async () => scanProject(await guardedDirectory(args.directory)));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_listing_read_workbook',
      description: '读取项目内 Excel/工作簿任意 sheet（含 Cover）整表或行窗口，返回坐标、隐藏/合并/公式表达式与警告。来源 case 守卫开启（PLUGIN_SOURCE_CASE_GATE）时必须携带可追溯 sourceCaseJson。',
      parameters: {
        directory: { ...string_type, required: true },
        workbookPath: { ...string_type, required: true },
        sheetId: { ...string_type, required: true },
        startRow: { type: 'number' },
        endRow: { type: 'number' },
        sourceCaseJson: { type: 'string', description: '守卫开启时必填：来源 case JSON（sourceEventId/caseId/sourceVersion/projectScope + sourceDigest）。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        // EL-15 守卫（必经）：开启后读取项目工作簿必须携带可追溯来源 case（缺失/篡改 fail-closed）。
        if (pluginSourceCaseGateEnabled()) {
          let intakeCase: ListingSourceCase | undefined;
          try {
            intakeCase = args.sourceCaseJson ? (JSON.parse(args.sourceCaseJson) as ListingSourceCase) : undefined;
          } catch {
            throw new ListingError('SOURCE_CASE_INPUT_INVALID');
          }
          const violation = listingSourceCaseIntakeViolation(intakeCase);
          if (violation !== null) {
            return {
              ok: false as const,
              code: violation,
              detail: `来源 case 守卫已开启（${PLUGIN_SOURCE_CASE_GATE_FLAG}）：读取项目工作簿必须携带可追溯来源 case；缺失或摘要篡改一律拒绝。`,
            };
          }
        }
        return run(async () =>
          readProjectWorksheet(
            await guardedDirectory(args.directory),
            args.workbookPath,
            args.sheetId,
            args.startRow !== undefined && args.endRow !== undefined
              ? { startRow: args.startRow, endRow: args.endRow }
              : undefined,
          ),
        );
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_listing_read_artifact',
      description: '读取项目内文本/SAS/R对象/压缩文件（受大小限制），文本返回原文，二进制返回base64与摘要。',
      parameters: { directory: { ...string_type, required: true }, path: { ...string_type, required: true } },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(async () => readProjectArtifact(await guardedDirectory(args.directory), args.path));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_listing_describe_dataset',
      description:
        '用本机R读取CSV/RDS/RData/sas7bdat/xpt，或加密zip数据包：按已交付程序的候选顺序自动推导密码（显式→项目目录分词→zip旁sidecar txt→zip文件名分词→文档名→无密码；ZipCrypto进程内解密，AES需本机7z），返回对象名、行列、列类型、样本及列级统计（每列NA计数、字符列空串计数、可数值化列的min/max/mean，均由R对实际数据计算），失败返回真实R诊断。需要操作者R配置。',
      parameters: {
        path: { ...string_type, required: true },
        maxRows: { type: 'number' },
        projectDir: { type: 'string' },
      },
      output,
      async execute(args, exec) {
        return run(async () => {
          const runtime = await resolveRuntime();
          return describeDataset(
            runtime,
            args.path,
            args.maxRows ?? 5,
            exec?.signal,
            args.projectDir ? { projectDir: args.projectDir } : undefined,
          );
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_listing_overview',
      description:
        '扫描目录并列出所有workbook的sheet名称（含Cover），不读取cell内容。可用于发现项目资料；不是任何后续工具的强制前置。',
      parameters: { directory: { ...string_type, required: true } },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(async () => overviewProject(await guardedDirectory(args.directory)));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_listing_read_sheet',
      description:
        '读取指定workbook sheet，返回完整单元格内容（含隐藏行列、公式表达式、合并范围）。sheetId可来自overview结果或调用方已知信息，不要求先调用overview。',
      parameters: {
        directory: { ...string_type, required: true },
        workbookPath: { ...string_type, required: true },
        sheetId: { ...string_type, required: true },
        startRow: { type: 'number' },
        endRow: { type: 'number' },
      },
      output,
      async execute(args, exec) {
        return run(async () => {
          const sheet = await readWorkflowSheet(
            await guardedDirectory(args.directory),
            args.workbookPath,
            args.sheetId,
            args.startRow !== undefined && args.endRow !== undefined
              ? { startRow: args.startRow, endRow: args.endRow }
              : undefined,
          );
          // REV-DSH r6-C6 CR01/CR02/CR03：实读原始数据的实际输出即服务端绑定（sha256），按会话×真实 run 有界记录，
          // 绑定精确 sheetKey；模型自报不作为凭据；宿主缺 session/真实 run 时不建立绑定（后续 check 将 fail-closed）。
          const dataDigest = createHash('sha256').update(JSON.stringify(sheet ?? null)).digest('hex');
          const runId = listingRunIdOf(knowledge);
          const bindings = readSheetBindingsOf(exec, runId);
          if (bindings && runId) {
            const sheetKey = `${args.workbookPath}#${args.sheetId}`;
            let bucket = bindings.get(dataDigest);
            if (!bucket) {
              if (bindings.size >= MAX_BINDING_BUCKETS) {
                const oldestBucket = bindings.keys().next().value;
                if (oldestBucket !== undefined) bindings.delete(oldestBucket);
              }
              bucket = new Map();
              bindings.set(dataDigest, bucket);
            }
            bucket.delete(sheetKey);
            if (bucket.size >= MAX_SHEETS_PER_BUCKET) {
              const oldestSheet = bucket.keys().next().value;
              if (oldestSheet !== undefined) bucket.delete(oldestSheet);
            }
            bucket.set(sheetKey, {
              sourceVersion: dataDigest,
              dataDigest,
              sheetKey,
              runId,
            });
          }
          return sheet;
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_listing_source_case_check',
      description:
        'Listing 生产来源 case 入口守卫（EL-15）：来源事件/个案编号/来源版本/项目范围 + 服务端摘要必须可追溯，'
        + '并与独立母本逐项对照（分母按去重键独立重算、去重键、汇总层次、明细行数、字段访视冻结映射）。'
        + '错版、摘要篡改、口径冲突、分母不一致一律拒绝并给出原因码。'
        + '开关 PLUGIN_SOURCE_CASE_GATE 默认关：关闭时 fail-closed 拒绝，不影响旧 Listing 路径。',
      parameters: {
        sourceCaseJson: { ...string_type, required: true as const, description: '来源 case JSON（含 sourceDigest；可用 buildListingSourceCase 装配）。' },
        coreJson: { ...string_type, required: true as const, description: 'Listing 用例核心 JSON（分母/去重键/汇总层次/明细行/字段访视映射/spec 版本，含来源追溯字段）。' },
        referenceJson: { ...string_type, required: true as const, description: '独立母本 JSON（与用例同形状的核对基准）。' },
        sheetKey: { ...string_type, description: '来源数据所在工作表标识（workbookPath#sheetId）；与 dm_listing_read_sheet 实读绑定逐字核对，缺省或不符一律拒绝（SOURCE_SHEET_MISSING/SOURCE_SHEET_MISMATCH）。' },
      },
      output,
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        return run(() => {
          if (!pluginSourceCaseGateEnabled()) {
            return {
              ok: false as const,
              code: 'PLUGIN_SOURCE_CASE_GATE_OFF',
              detail: `开关 ${PLUGIN_SOURCE_CASE_GATE_FLAG} 未开启：不执行来源 case 守卫；旧 Listing 路径不受影响。`,
            };
          }
          const parse = (value: string, code: string): unknown => {
            try {
              return JSON.parse(value) as unknown;
            } catch {
              throw new ListingError(code);
            }
          };
          const sourceCase = parse(args.sourceCaseJson, 'SOURCE_CASE_INPUT_INVALID') as ListingSourceCase;
          // REV-DSH r6-C6 CR01/CR03：只认同 session、真实 run（ctx.clinicalKnowledge.runId）、同 sheet、同版本的实读绑定；
          // 宿主 pipeline.js:109 每次调用 callId/rootCallId 不同（不是 run），不参与隔离；缺 run 源一律 fail-closed。
          const runId = listingRunIdOf(knowledge);
          const runBindings = existingRunBindingsOf(exec, runId);
          const bindingViolation = listingRunBindingViolation(sourceCase, runBindings, args.sheetKey, runId);
          if (bindingViolation !== null) {
            const detail = bindingViolation === 'SOURCE_RUN_MISSING'
              ? '宿主未注入真实 run（ctx.clinicalKnowledge.runId 为空）：无法核对实读绑定（fail-closed）。'
              : bindingViolation === 'SOURCE_SHEET_MISMATCH'
                ? '来源 case 声明的 sheetKey 与实读绑定不符：sourceVersion 对应的实读数据并非来自该 sheet（sheet 隔离拒绝）。'
                : bindingViolation === 'SOURCE_SHEET_MISSING'
                  ? '缺少 sheetKey：必须声明来源数据所在 workbookPath#sheetId，与实读绑定逐字核对。'
                  : '尚无本 session 本 run 的实读绑定或版本/摘要不符：先用 dm_listing_read_sheet 实读原始数据，再在同一 run 内执行来源 case 守卫（跨 run/换 session/换 sheet/自算摘要一律拒绝）。';
            return { ok: false as const, code: bindingViolation, detail };
          }
          const trusted = runBindings?.get(sourceCase.sourceVersion)?.get(args.sheetKey ?? '');
          const result = validateListingSourceGuard({
            sourceCase,
            trusted,
            core: parse(args.coreJson, 'SOURCE_CASE_INPUT_INVALID') as ListingGuardCore,
            reference: parse(args.referenceJson, 'SOURCE_CASE_INPUT_INVALID') as ListingGuardReference,
          });
          return result.ok
            ? { ...result, ok: true as const, notice: '来源 case 可追溯且与独立母本一致（分母独立复核通过）。' }
            : { ...result, ok: false as const, code: 'SOURCE_CASE_REJECTED' };
        });
      },
    }),
  );
  if (!consumer) {
    ctx.tools.register(
      defineTool({
        name: 'dm_listing_knowledge_capture',
        description:
          '把 Listing 方法经验直接沉淀到统一知识库（shared 作用域、AUTO_INGEST 来源）。'
          + '同一幂等键（idempotencyKey）重复提交幂等返回既有条目，不新增修订。'
          + '抽象只接受安全六字段（applicability/method/validationStrategy/limitations/syntheticCases/version）：正文去项目化，'
          + '禁止项目正文、本机路径、联系方式、证件号、工具输出原文与项目代号——平台卫生检查拒绝时只回报类别计数。'
          + 'title 与 topics 均必填：title 为 1–200 字符内容化标题；topics 为 dm-listing 统一主题别名数组（非空），未知主题整条拒绝。'
          + '成功返回 {status:"DELIVERED", knowledgeId, revision, contentDigest, duplicate}：knowledgeId@revision 即统一库条目引用。',
        parameters: {
          projectId: {
            ...string_type,
            required: true,
            description: '当前项目 ID（须与运行绑定一致）。',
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
            description: '可由已安装验证器复现的窄声明（≤512 字符）；作为条目的理由与可复现验证说明。',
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
            description: '必填：1–200 字符的内容化标题（去项目化），供统一库展示与引用，不得留空或复用模板标题 Safe abstraction <version>。',
          },
          topics: {
            type: 'array',
            items: { type: 'string' },
            required: true,
            description: `必填统一主题别名数组（非空、去重）；dm-listing 可用值：${LISTING_UNIFIED_TOPICS.join('、') || 'manual、medical、row-logic、output-qc、intake、als、sas、runtime、pk、pk-be、pk-sad-mad'}（也可用统一主题 id）。未知主题整条拒绝。`,
          },
          cardMeta: {
            type: 'object',
            additionalProperties: true,
            description: '可选判定卡元数据（封闭五键 scenarioFamily/appliesTo/evidenceSlots/triage/conflictsWith）：封闭键校验在平台服务层执行，不合规整条拒绝（KNOWLEDGE_CARD_META_INVALID）。',
          },
        },
        output,
        async execute(args, exec) {
          exec.signal.throwIfAborted();
          // 原生 ToolExecution 没有企业主体与项目委托，拒绝从模型参数拼接租户。
          if (productionCapture) return { ok: false, code: 'KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED',
            detail: '请通过企业网关授权后由平台受信知识服务通道提交统一知识库（POST /unified/ingest）。' };
          return run(() => knowledge.unifiedCaptureSafeAbstract(
            { pluginId: LISTING_PLUGIN_ID, projectId: args.projectId },
            safeCaptureInput(args),
          ));
        },
      }),
    );
  }

  ctx.tools.register(
    defineTool({
      name: 'dm_listing_status',
      description: '列出 Listing 场景知识和可用范围。不限制 Harness 的通用工具或智能能力。',
      parameters: {},
      output,
      async execute(_args, exec) {
        exec.signal.throwIfAborted();
        return run(() => ({
          version: LISTING_PLUGIN_VERSION,
          knowledgeVersion: KNOWLEDGE_VERSION,
          scenarios: SCENARIOS,
          profiles,
          seedState,
          scope:
            '插件工具接入操作者提供的本地项目（只读）与内置合成示例；DeepSeek 通用能力不受此开关限制。知识激活仅覆盖候选声明的claims，工具回归通过不等于方法正文已验证。',
        }));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_listing_list_tasks',
      description: '恢复当前会话所属的持久合成任务，返回任务ID和版本，不访问其他会话任务或原始临床data。',
      parameters: {},
      output,
      async execute(_args, exec) {
        return run(() => service(exec).list());
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_listing_open_demo',
      description:
        '创建由插件构造的人工合成项目，包含 spec/ALS/schema/CSV。不能用参数指定真实目录或将真实数据标为合成。',
      parameters: {
        scenario: { type: 'string', required: true, enum: [...SCENARIOS] },
        pkType: { type: 'string', enum: ['be', 'sad-mad'] },
        ambiguous: { type: 'boolean', description: '创建需求 sheet 版本冲突以验证向用户询问。' },
      },
      output,
      async execute(args, exec) {
        return run(() =>
          service(exec).open(scenario(args.scenario), args.pkType as 'be' | 'sad-mad' | undefined, args.ambiguous),
        );
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_listing_inspect',
      description:
        '列出合成 spec 的 sheet 名称（含 Cover，均标记可读）、任务版本和执行/QC摘要，不读单元格或执行原始日志。',
      parameters: { workspaceId: id },
      output,
      async execute(args, exec) {
        return run(() => service(exec).sheets(args.workspaceId));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_listing_read_requirements',
      description:
        '读取确定的合成需求 sheet；需求 sheet 识别不确定时在读取任何候选 cell 前由可信 UI 列出全部 sheet（含 Cover）询问用户，不按名称拒绝读取。',
      parameters: { workspaceId: id },
      output,
      async execute(args, exec) {
        return run(() =>
          service(exec).readRequirements(
            args.workspaceId,
            async (question) => {
              const result = await ctx.userQuestions.ask({
                questions: [question],
                agent: exec.agent,
                signal: exec.signal,
              });
              const answer = result.answers.find((a) => a.id === question.id);
              if (!answer || answer.custom?.trim()) throw new ListingError('SHEET_SELECTION_REQUIRED');
              return answer.selected;
            },
            exec.signal,
          ),
        );
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_listing_save_requirements',
      description:
        '保存需求理解 IR，不替代 Harness 推理。itemsJson 为条目数组：id/meaning/condition/columns(string[])/mapping/validation/unresolved(string[])。',
      parameters: { workspaceId: id, itemsJson: { type: 'string', required: true } },
      output,
      async execute(args, exec) {
        return run(() => {
          if (args.itemsJson.length > 200000) throw new ListingError('IR_TOO_LARGE');
          let v: unknown;
          try {
            v = JSON.parse(args.itemsJson);
          } catch {
            throw new ListingError('INVALID_IR_JSON');
          }
          if (
            !Array.isArray(v) ||
            v.some(
              (x) =>
                !x ||
                typeof x !== 'object' ||
                ['id', 'meaning', 'condition', 'mapping', 'validation'].some((k) => typeof x[k] !== 'string') ||
                ['columns', 'unresolved'].some(
                  (k) => !Array.isArray(x[k]) || x[k].some((s: unknown) => typeof s !== 'string'),
                ),
            )
          )
            throw new ListingError('INVALID_IR_JSON');
          return service(exec).saveRequirements(args.workspaceId, v as Item[]);
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_listing_save_program',
      description: '保存 Harness 自主编写的 R 程序草稿到合成工作区。不自动执行代码、不伪报测试通过。',
      parameters: { workspaceId: id, code: { type: 'string', required: true } },
      output,
      async execute(args, exec) {
        return run(() => service(exec).saveProgram(args.workspaceId, args.code));
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_listing_validate_synthetic',
      description:
        '申请用户批准后实际运行已保存的合成 R 版本，并由独立固定检查器验证 output.csv。非隔离执行，不支持真实data；无运行时配置就拒绝。',
      parameters: { workspaceId: id },
      output,
      async execute(args, exec) {
        return run(async () => {
          const executable = process.env.DSH_LISTING_R_EXECUTABLE,
            home = process.env.DSH_LISTING_R_HOME;
          const kind = process.env.DSH_LISTING_R_KIND;
          if (!executable || !home || (kind !== 'Rterm' && kind !== 'Rscript'))
            throw new ListingError('OPERATOR_R_CONFIG_REQUIRED');
          const runtime: RuntimeSpec = { executable, home, kind };
          await probeRuntime(runtime);
          return service(exec).validateSynthetic(
            args.workspaceId,
            runtime,
            async (details) => {
              const label = '批准本次合成代码执行';
              const questionId = `run-${args.workspaceId}-${details.programDigest}`;
              const result = await ctx.userQuestions.ask({
                agent: exec.agent,
                signal: exec.signal,
                questions: [
                  {
                    id: questionId,
                    question: '是否执行此版本的合成 R 代码？',
                    detail: `仅内置合成输入，但这是当前操作者权限下的非隔离任意代码执行，不是安全沙箱。请先审核程序。SHA256: ${details.programDigest}；运行时: ${details.runtime.kind}。不得接入真实data。`,
                    options: [{ label }, { label: '取消' }],
                    multiSelect: false,
                  },
                ],
              });
              const answer = result.answers.find((a) => a.id === questionId);
              return !answer?.custom?.trim() && answer?.selected.length === 1 && answer.selected[0] === label;
            },
            exec.signal,
          );
        });
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_listing_recover_interrupted',
      description:
        '恢复异常退出宿主遗留的 RUNNING 合成任务。先检查记录的 R 进程 PID 是否仍在运行，仍活动则直接拒绝；PID 无记录时由可信 UI 要求操作者确认整个旧进程树已停止。不是自动终止或重跑，不采信残留输出。',
      parameters: { workspaceId: id },
      output,
      async execute(args, exec) {
        return run(() =>
          service(exec).recoverInterrupted(
            args.workspaceId,
            async (details) => {
              const label = '已确认旧进程树全部停止，标记中断';
              const questionId = `recover-${args.workspaceId}-${details.runId}`;
              const result = await ctx.userQuestions.ask({
                agent: exec.agent,
                signal: exec.signal,
                questions: [
                  {
                    id: questionId,
                    question: '是否确认旧执行进程树已全部停止并恢复任务？',
                    detail: `PID 证据: ${details.pidEvidence}。运行已异常中断，残留输出不可采信。请先确认旧 R 进程已全部停止，不能确认就取消。不要按旧 PID 盲目终止其他进程。运行 ${details.runId}；程序 SHA256 ${details.programDigest}。确认仅标记 INTERRUPTED、解锁编辑，不会自动执行或把残留结果当作 PASS。`,
                    options: [{ label }, { label: '无法确认，保持阻断' }],
                    multiSelect: false,
                  },
                ],
              });
              const answer = result.answers.find((a) => a.id === questionId);
              return !answer?.custom?.trim() && answer?.selected.length === 1 && answer.selected[0] === label;
            },
            exec.signal,
          ),
        );
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'dm_listing_prepare_delivery',
      description: '生成 R 代码草稿交付清单，明确未运行和未验证状态，不等于真实 QC 或发布批准。',
      parameters: { workspaceId: id },
      output,
      async execute(args, exec) {
        return run(() => service(exec).delivery(args.workspaceId));
      },
    }),
  );
}

// KA15 黄金集需要的自持知识导出（平台种子单一来源仍是 knowledge-seeds.ts）。
export { listingSeeds, listingKnowledgeContribution, LISTING_PLUGIN_ID, LISTING_SEED_VERSION } from './knowledge-seeds.js';
