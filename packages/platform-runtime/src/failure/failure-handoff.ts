/** 失败交接（FAL-02）：模型失灵落 FAILED 后生成可读交接内容（已完成、未完成、分段产物
 *  位置），重试 Run 的输入必须携带该交接件；给用户的说明必须是可读句子而非空回复。 */
import { HANDOFF_SCHEMA } from '../handoff/handoff-schema.js';

export interface FailureHandoffInput {
  readonly reasonCode: string;
  readonly completed: readonly string[];
  readonly incomplete: readonly string[];
  readonly segmentedArtifactPaths: readonly string[];
}

export interface FailureHandoffContent extends FailureHandoffInput {
  readonly summary: string;
}

export class FailureHandoffError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const listOrNone = (items: readonly string[]): string => (items.length === 0 ? '无' : items.join('；'));

/** 生成结构化失败交接内容：原因码 + 已完成 + 未完成 + 分段产物位置，附一句可读摘要；
 *  入参数组被拷贝，调用方后续修改不影响交接内容。 */
export function failureHandoffContent(input: FailureHandoffInput): FailureHandoffContent {
  const summary =
    `因 ${input.reasonCode} 中止：已完成 ${input.completed.length} 项，` +
    `未完成 ${input.incomplete.length} 项，分段产物 ${input.segmentedArtifactPaths.length} 份待续。`;
  return {
    reasonCode: input.reasonCode,
    summary,
    completed: [...input.completed],
    incomplete: [...input.incomplete],
    segmentedArtifactPaths: [...input.segmentedArtifactPaths],
  };
}

/** 给用户的一句话失败说明（zh/en），始终非空且包含原因码与处置去向，不返回模型原始空回复。 */
export function readableFailureMessage(
  code: string,
  handoff: FailureHandoffContent,
  lang: 'zh' | 'en',
): string {
  if (lang === 'en') {
    return `The run stopped with ${code}: ${handoff.completed.length} item(s) completed, ` +
      `${handoff.incomplete.length} incomplete, ${handoff.segmentedArtifactPaths.length} partial artifact(s) saved; ` +
      `a retry run resumes from the handoff.`;
  }
  return `本次运行因 ${code} 中止：已完成 ${listOrNone(handoff.completed)}；` +
    `未完成 ${listOrNone(handoff.incomplete)}；分段产物保存于 ${listOrNone(handoff.segmentedArtifactPaths)}；` +
    `重试的新 Run 将以交接件为输入续做。`;
}

/** 校验重试 Run 的输入携带 schema 合法的交接件；输入不是对象或缺 handoff 时抛
 *  RETRY_INPUT_MISSING_HANDOFF。 */
export function assertRetryInputCarriesHandoff(retryInput: unknown): void {
  if (!isRecord(retryInput)) {
    throw new FailureHandoffError('RETRY_INPUT_MISSING_HANDOFF', '重试输入必须是携带交接件的对象');
  }
  const handoff = retryInput['handoff'];
  if (!isRecord(handoff) || handoff['schema'] !== HANDOFF_SCHEMA) {
    throw new FailureHandoffError('RETRY_INPUT_MISSING_HANDOFF', '重试输入缺少 schema 合法的交接件 (handoff)');
  }
}
