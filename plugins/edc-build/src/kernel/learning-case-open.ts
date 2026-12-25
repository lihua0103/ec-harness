/** 学习个案新开：未给 sourceCaseId 时按差异清单的来源运行新开 PENDING 个案，供安全捕获引用。
 *  请求形状与 dm-dvp 一致，sourceEvent.runId 必须等于差异清单的 runId，否则平台沉淀校验拒绝。 */
import { createHash, randomUUID } from 'node:crypto';
import { EdcBuildError } from '../errors.js';

export interface CaptureRuntime {
  runId?: string;
  roleId?: string;
  roleVersion?: string;
  learningCaseOpen?: (request: unknown, input: unknown) => unknown;
}

export interface LearningCaseOpener {
  learningCaseOpen: (request: unknown, input: unknown) => unknown;
}

export interface FreshCaseRequest {
  context: Record<string, unknown>;
  input: { sourceEvent: Record<string, unknown>; hypothesisKey: string };
}

const LEARNING_CASE_HYPOTHESIS_KEY = 'PENDING_ANALYSIS';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const sha256Hex = (text: string): string => createHash('sha256').update(text).digest('hex');

export function buildFreshCaseRequest(input: {
  projectId: string;
  roleId: string;
  scenario: string;
  roleVersion?: string;
  witnessRunId: string;
  captureRunId: string;
  contributor: string;
}): FreshCaseRequest {
  const eventId = `learning-fresh:${input.captureRunId}:${randomUUID()}`;
  const artifactRef = sha256Hex(`${eventId}:${input.projectId}`);
  const artifactDigest = sha256Hex(`${eventId}:artifact`);
  const kind = 'run.succeeded';
  const sourceEvent = {
    eventId,
    contributor: input.contributor,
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
        clinical: {
          kind,
          runId: input.witnessRunId,
          eventId,
          contributor: input.contributor,
          projectionVersion: 'l01-case/1',
        },
      },
    },
  };
  const context = {
    pluginId: input.contributor,
    projectId: input.projectId,
    roleId: input.roleId,
    scenario: input.scenario,
    ...(input.roleVersion ? { roleVersion: input.roleVersion } : {}),
  };
  return { context, input: { sourceEvent, hypothesisKey: LEARNING_CASE_HYPOTHESIS_KEY } };
}

function openError(error: unknown): never {
  if (error instanceof Error && (error.message.startsWith('KNOWLEDGE_') || error.message.startsWith('LEARNING_'))) {
    throw new EdcBuildError(error.message, error.message);
  }
  throw error;
}

function caseIdOf(raw: unknown): string {
  const outer = isRecord(raw) ? raw : {};
  const record = isRecord(outer.case) ? outer.case : outer;
  if (!isRecord(raw) || typeof record.caseId !== 'string' || !record.caseId.trim()) {
    throw new EdcBuildError('LEARNING_CASE_OPEN_FAILED', 'learningCaseOpen 未返回合法 caseId');
  }
  return record.caseId.trim();
}

export async function openFreshCase(request: FreshCaseRequest, opener: LearningCaseOpener): Promise<string> {
  let raw: unknown;
  try {
    raw = await Promise.resolve(opener.learningCaseOpen.call(opener, request.context, request.input));
  } catch (error) {
    openError(error);
  }
  return caseIdOf(raw);
}
