/** dm_dvp_learning_case 工具：按项目查询本插件的学习个案，供学习类 Run 找到待处理沉淀来源；
 *  fresh=true 时经知识访问层 learningCaseOpen 新开一个个案（PENDING），供多个供稿角色各自取得来源个案。 */
import { createHash, randomUUID } from 'node:crypto';
import { DvpError } from './parse.js';
import { DVP_PLUGIN_ID } from './knowledge-seeds.js';

export const LEARNING_CASE_TOOL_NAME = 'dm_dvp_learning_case';
export const LEARNING_CASE_HYPOTHESIS_KEY = 'PENDING_ANALYSIS';
const DEFAULT_SCENARIO = 'dvp.distill';
const DEFAULT_ROLE_ID = 'clinical.dm-programmer';

export type LearningCaseStatusFilter = 'PENDING' | 'PROPOSED';

export interface LearningCaseOpenInput {
  sourceEvent: Record<string, unknown>;
  hypothesisKey: string;
}

export interface LearningCaseKnowledge {
  learningCases?: (
    context: { pluginId: string; projectId?: string },
    options: { status: LearningCaseStatusFilter; limit: number },
  ) => unknown;
  learningCaseOpen?: (
    context: Record<string, unknown>,
    input: LearningCaseOpenInput,
  ) => unknown;
}

export interface LearningCaseRuntime {
  roleId?: string;
  roleVersion?: string;
  runId?: string;
}

export interface LearningCaseToolArgs {
  projectId?: unknown;
  runId?: unknown;
  status?: unknown;
  fresh?: unknown;
  roleId?: unknown;
  roleVersion?: unknown;
}

export interface LearningCaseResult {
  ok: true;
  code: 'OK';
  caseId: string;
  status: string;
  roleId: string | null;
  scenario: string | null;
  createdAt: string;
  sourceRunId: string | null;
  notice: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined;

interface Candidate { createdAt: string; updatedAt: string; caseId: string }

function isNewer(candidate: Candidate, current: Candidate): boolean {
  if (candidate.createdAt !== current.createdAt) return candidate.createdAt > current.createdAt;
  if (candidate.updatedAt !== current.updatedAt) return candidate.updatedAt > current.updatedAt;
  return candidate.caseId > current.caseId;
}

function pickLatest(records: unknown[], projectId: string, status: string, runId: string | undefined): Record<string, unknown> | undefined {
  let latest: Record<string, unknown> | undefined;
  let latestKey: Candidate | undefined;
  for (const record of records) {
    if (!isRecord(record) || typeof record.caseId !== 'string' || !record.caseId.trim()) continue;
    if (record.status !== status) continue;
    if (typeof record.projectId === 'string' && record.projectId !== projectId) continue;
    const sourceEvent = isRecord(record.sourceEvent) ? record.sourceEvent : {};
    if (runId !== undefined && sourceEvent.runId !== runId) continue;
    const createdAt = typeof record.createdAt === 'string' ? record.createdAt : '';
    const updatedAt = typeof record.updatedAt === 'string' ? record.updatedAt : '';
    const key: Candidate = { createdAt, updatedAt, caseId: record.caseId };
    if (!latestKey || isNewer(key, latestKey)) {
      latest = record;
      latestKey = key;
    }
  }
  return latest;
}

const sha256Hex = (text: string): string => createHash('sha256').update(text).digest('hex');

function openError(error: unknown): never {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('KNOWLEDGE_') || message.startsWith('LEARNING_')) {
    throw new DvpError(message, `${message}：学习个案新开失败。`);
  }
  throw error;
}

export interface FreshCaseRequest {
  context: Record<string, unknown>;
  input: LearningCaseOpenInput;
}

export function buildFreshCaseRequest(input: {
  projectId: string;
  roleId: string;
  scenario: string;
  roleVersion?: string;
  witnessRunId: string;
  captureRunId: string;
}): FreshCaseRequest {
  const eventId = `learning-fresh:${input.captureRunId}:${randomUUID()}`;
  const artifactRef = sha256Hex(`${eventId}:${input.projectId}`);
  const artifactDigest = sha256Hex(`${eventId}:artifact`);
  const kind = 'run.succeeded';
  const sourceEvent = {
    eventId,
    contributor: 'dm-dvp',
    projectionVersion: 'l01-case/1',
    kind,
    runId: input.witnessRunId,
    payloadVersion: 2,
    semantics: {
      clinical: {
        roleId: input.roleId,
        scenario: input.scenario,
        ...(input.roleVersion ? { roleVersion: input.roleVersion } : {}),
        artifactRef,
        artifactDigest,
        clinical: { kind, runId: input.witnessRunId, eventId, contributor: 'dm-dvp', projectionVersion: 'l01-case/1' },
      },
    },
  };
  const context = {
    pluginId: DVP_PLUGIN_ID,
    projectId: input.projectId,
    roleId: input.roleId,
    scenario: input.scenario,
    ...(input.roleVersion ? { roleVersion: input.roleVersion } : {}),
  };
  return { context, input: { sourceEvent, hypothesisKey: LEARNING_CASE_HYPOTHESIS_KEY } };
}

function openedCaseRecord(raw: unknown): Record<string, unknown> {
  const outer = isRecord(raw) ? raw : {};
  const record = isRecord(outer.case) ? outer.case : outer;
  if (typeof record.caseId !== 'string' || !record.caseId.trim()) {
    throw new DvpError('KNOWLEDGE_LEARNING_CASE_OPEN_INVALID', 'learningCaseOpen 未返回合法 caseId');
  }
  return record;
}

export async function openFreshCase(
  request: FreshCaseRequest,
  knowledge: LearningCaseKnowledge,
  fallback: LearningCaseKnowledge | undefined,
): Promise<Record<string, unknown>> {
  const openerSource = typeof knowledge.learningCaseOpen === 'function'
    ? knowledge : fallback && typeof fallback.learningCaseOpen === 'function' ? fallback : undefined;
  if (!openerSource) {
    throw new DvpError('KNOWLEDGE_LEARNING_CASE_UNAVAILABLE', '知识通道未提供 learningCaseOpen 写入');
  }
  let raw: unknown;
  try {
    raw = await Promise.resolve(openerSource.learningCaseOpen!.call(openerSource, request.context, request.input));
  } catch (error) {
    openError(error);
  }
  return openedCaseRecord(raw);
}

async function openFreshLearningCase(
  args: LearningCaseToolArgs,
  knowledge: LearningCaseKnowledge,
  fallback: LearningCaseKnowledge | undefined,
  runtime: LearningCaseRuntime,
): Promise<LearningCaseResult> {
  const projectId = textOf(args.projectId)?.trim() as string;
  const roleId = runtime.roleId ?? textOf(args.roleId)?.trim() ?? DEFAULT_ROLE_ID;
  const roleVersion = runtime.roleVersion ?? textOf(args.roleVersion)?.trim();
  const runId = textOf(args.runId)?.trim() ?? runtime.runId ?? 'dvp-learning';
  const request = buildFreshCaseRequest({
    projectId, roleId, scenario: DEFAULT_SCENARIO, ...(roleVersion ? { roleVersion } : {}),
    witnessRunId: runId, captureRunId: runId,
  });
  const record = await openFreshCase(request, knowledge, fallback);
  const sourceEvent = isRecord(record.sourceEvent) ? record.sourceEvent : {};
  const semantics = isRecord(sourceEvent.semantics) ? sourceEvent.semantics : {};
  const clinical = isRecord(semantics.clinical) ? semantics.clinical : {};
  return {
    ok: true,
    code: 'OK',
    caseId: record.caseId as string,
    status: textOf(record.status) ?? 'PENDING',
    roleId: textOf(record.roleId) ?? textOf(clinical.roleId) ?? roleId,
    scenario: textOf(record.scenario) ?? textOf(clinical.scenario) ?? DEFAULT_SCENARIO,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : '',
    sourceRunId: textOf(sourceEvent.runId) ?? runId,
    notice: '已新开 PENDING 学习个案；沉淀时以 caseId 作为 sourceCaseId。',
  };
}

export async function executeLearningCaseTool(
  args: LearningCaseToolArgs,
  knowledge: LearningCaseKnowledge,
  options: { runtime?: LearningCaseRuntime; fallback?: LearningCaseKnowledge } = {},
): Promise<LearningCaseResult> {
  const projectId = textOf(args.projectId)?.trim();
  if (!projectId) {
    throw new DvpError('KNOWLEDGE_LEARNING_CASE_PROJECT_REQUIRED', 'projectId 必填且必须是非空字符串');
  }
  if (args.fresh !== undefined && typeof args.fresh !== 'boolean') {
    throw new DvpError('KNOWLEDGE_LEARNING_CASE_FRESH_INVALID', 'fresh 必须是布尔值');
  }
  if (args.fresh === true) {
    return openFreshLearningCase(args, knowledge, options.fallback, options.runtime ?? {});
  }
  const status = args.status === undefined ? 'PENDING' : args.status;
  if (status !== 'PENDING' && status !== 'PROPOSED') {
    throw new DvpError('KNOWLEDGE_LEARNING_CASE_STATUS_INVALID', 'status 只接受 PENDING 或 PROPOSED');
  }
  const runId = textOf(args.runId)?.trim();
  const fallback = options.fallback;
  const querySource = typeof knowledge.learningCases === 'function'
    ? knowledge : fallback && typeof fallback.learningCases === 'function' ? fallback : undefined;
  if (!querySource) {
    throw new DvpError('KNOWLEDGE_LEARNING_CASE_UNAVAILABLE', '知识通道未提供 learningCases 读取');
  }
  let raw: unknown;
  try {
    raw = await Promise.resolve(querySource.learningCases!.call(
      querySource, { pluginId: DVP_PLUGIN_ID, projectId }, { status, limit: 200 },
    ));
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message.startsWith('KNOWLEDGE_')) throw new DvpError(message, `${message}：学习个案查询失败。`);
    throw error;
  }
  const records = Array.isArray(raw) ? raw : [];
  const latest = pickLatest(records, projectId, status, runId);
  if (!latest) {
    throw new DvpError(
      'KNOWLEDGE_LEARNING_CASE_NOT_FOUND',
      `未找到匹配的学习个案（status=${status}${runId ? `，runId=${runId}` : ''}）。`,
    );
  }
  const sourceEvent = isRecord(latest.sourceEvent) ? latest.sourceEvent : {};
  const semantics = isRecord(sourceEvent.semantics) ? sourceEvent.semantics : {};
  const clinical = isRecord(semantics.clinical) ? semantics.clinical : {};
  const roleId = textOf(latest.roleId) ?? textOf(clinical.roleId) ?? null;
  const scenario = textOf(latest.scenario) ?? textOf(clinical.scenario) ?? null;
  const sourceRunId = textOf(sourceEvent.runId) ?? null;
  return {
    ok: true,
    code: 'OK',
    caseId: latest.caseId as string,
    status: latest.status as string,
    roleId,
    scenario,
    createdAt: typeof latest.createdAt === 'string' ? latest.createdAt : '',
    sourceRunId,
    notice: '返回该项目匹配条件下的最新一条学习个案；沉淀时以 caseId 作为 sourceCaseId。',
  };
}
