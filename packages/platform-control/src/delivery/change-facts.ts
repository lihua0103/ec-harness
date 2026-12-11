/** 差异六类事实的取数（DLV-06）：把一条 Run 记录投影成内核的 ChangeFacts。六类各取各的来源，
 *  取不到的事实如实置 null，不从其他类推导，也不把摘要相同当作业务等价。纯函数，不改入参。 */
import { createHash } from 'node:crypto';
import type { ChangeFacts } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import type { RunRecord } from '../store.js';

/** 结果事实的取数形状：RunFinding 的只读投影；不 import service.ts，避免控制面大文件的反向耦合。 */
export interface ChangeFindingFact {
  key: string;
  kind: string;
  severity?: string;
  summary?: string;
  fields?: Record<string, string | number | boolean>;
}

/** 参与取数的 Run：RunRecord 本身没有 findings 列（发现项单独落库），由调用方按需附带；
 *  structure/environment 也是每条 Run 各自的事实，不从其他类推导，缺省即未知。 */
export type ChangeFactsRun = RunRecord & {
  findings?: readonly ChangeFindingFact[];
  structure?: string | null;
  environment?: string | null;
};

/** 不可比较原因键：某一侧该类取不到事实。只给键不给中文判断，文案由展示层本地化。 */
export const INCOMPARABLE_REASON = {
  bothUnknown: 'CHANGE_FACT_BOTH_UNKNOWN',
  beforeUnknown: 'CHANGE_FACT_BEFORE_UNKNOWN',
  afterUnknown: 'CHANGE_FACT_AFTER_UNKNOWN',
} as const;

export type IncomparableReason = (typeof INCOMPARABLE_REASON)[keyof typeof INCOMPARABLE_REASON];

/** 摘要取数：缺失或空串都按「该侧取不到事实」处理，如实置 null。 */
const evidenceOf = (value: string | null | undefined): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;

/** 规范 JSON：对象键递归排序、数组保序，只接受 JSON 标量；非 JSON 值按取数非法拒绝。 */
const canonical = (value: unknown): string => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`;
  }
  throw new PlatformError('CHANGE_REPORT_FACT_INVALID', 'findings');
};

/** 发现项摘要：先按 key、再按 kind 排序抹平落库顺序，再取规范 JSON 的 sha256。 */
const findingsDigest = (findings: readonly ChangeFindingFact[]): string => {
  const ordered = [...findings].sort((left, right) =>
    left.key === right.key ? left.kind.localeCompare(right.kind) : left.key.localeCompare(right.key),
  );
  return createHash('sha256').update(canonical(ordered)).digest('hex');
};

/** 代码事实：有发布摘要就用摘要；否则退到 appId@appVersion（版本变化本身即代码变化）。
 *  两段都缺时如实置 null，不拼出 'undefined@undefined' 这种伪事实。 */
const codeFact = (run: ChangeFactsRun): string | null => {
  const digest = evidenceOf(run.releaseDigest);
  if (digest !== null) return digest;
  const appId = evidenceOf(run.appId);
  const appVersion = evidenceOf(run.appVersion);
  if (appId === null && appVersion === null) return null;
  return `${run.appId}@${run.appVersion}`;
};

/** 六类事实：input=输入摘要；structure/environment 只取该条 Run 自身的字段；rule=知识发布清单摘要；
 *  code=发布摘要（缺失时退到 appId@appVersion）；result=发现项摘要，
 *  未带发现项时 null（空数组是已知的「无发现项」，照常取摘要）。 */
export const changeFactsOf = (run: ChangeFactsRun): ChangeFacts => ({
  input: evidenceOf(run.inputDigest),
  structure: run.structure ?? null,
  rule: evidenceOf(run.knowledge?.release?.manifestDigest),
  code: codeFact(run),
  result: run.findings === undefined ? null : findingsDigest(run.findings),
  environment: run.environment ?? null,
});
