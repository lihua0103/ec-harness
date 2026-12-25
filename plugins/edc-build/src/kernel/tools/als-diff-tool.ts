/** edc_build_als_diff 处理函数：解析两侧输入的 base64/路径给法，调用对照引擎并返回指标与产物路径。 */
import { EdcBuildError } from '../../errors.js';
import { alsDiffRound } from '../als-diff/index.js';
import { resolveInputSource } from './input-source.js';
import { resolveWorkspaceOutputDir } from './output-file.js';

function requireText(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== 'string' || !value.trim()) {
    throw new EdcBuildError('ALS_DIFF_INPUT_INVALID', `${field} 必填且必须是非空字符串`);
  }
  return value.trim();
}

function resolveRunId(record: Record<string, unknown>, defaultRunId?: string): string {
  const raw = record.runId;
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  const absent = raw === undefined || (typeof raw === 'string' && !raw.trim());
  if (absent && typeof defaultRunId === 'string' && defaultRunId.trim()) return defaultRunId.trim();
  return requireText(record, 'runId');
}

export async function executeAlsDiffTool(args: unknown, defaultRunId?: string): Promise<Record<string, unknown>> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new EdcBuildError('ALS_DIFF_INPUT_INVALID', '参数必须是对象');
  }
  const record = args as Record<string, unknown>;
  const roundId = requireText(record, 'roundId');
  const runId = resolveRunId(record, defaultRunId);
  const outDir = resolveWorkspaceOutputDir(requireText(record, 'outDir'));
  const baseline = resolveInputSource(record.baseline, 'baseline', 'BASELINE_INPUT_TOO_LARGE');
  const generated = resolveInputSource(record.generated, 'generated', 'ALS_INPUT_TOO_LARGE');
  const result = await alsDiffRound({
    roundId,
    runId,
    outDir,
    baseline: baseline.bytes,
    generated: generated.bytes,
    ...(baseline.fileName !== undefined ? { baselineFileName: baseline.fileName } : {}),
    ...(generated.fileName !== undefined ? { generatedFileName: generated.fileName } : {}),
  });
  return {
    ok: true,
    code: 'OK',
    metrics: result.metrics,
    files: result.files,
    notice: '对照完成：差异集 manifest、逐条差异清单、归因模板与完整对照 Excel 已写入 outDir；attribution 初值全量 unclassified，逐条归因后再走沉淀。',
  };
}
