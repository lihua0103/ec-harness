/** 评分侧对照（脚本内做，不在 Run 内）：找最新草稿 xml、读人工 ALS、调用 alsDiffRound 落盘指标与差异产物，
 *  随后调用 benchmarkWorkbooks 计算 19 维基准（独立错误处理，不改变原评分与 failureCodes）；
 *  任何缺失/失败都记稳定错误码返回，不向调用方抛异常。19 维未算时在摘要注明。 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { errorCodeOf } from '../dvp-learning-round/errors.mjs';
import { locateRoundDraft, locateManualAls } from './resolve.mjs';
import { loadEdcBuildEngine } from './engine.mjs';

export const BENCHMARK_19_NOTE = '19 维未算：脚本侧重用 alsDiffRound，未单独调用 edc_build_benchmark 的 19 维内核';

function comparisonOutDirOf(workspaceEdc, roundId) {
  return join(workspaceEdc, '4-EDC-BUILD', 'comparison', roundId);
}

function emptyBenchmark(reason) {
  return { computed: false, reason };
}

/** 调用 lib 的 benchmarkWorkbooks 算 19 维；失败/形状非法只落 benchmark19，不影响 alsDiff 评分与 failureCodes。 */
async function computeBenchmark19(engine, { baselineBytes, generatedBytes, baselineFileName, generatedFileName }) {
  try {
    const result = await engine.benchmarkWorkbooks({
      baseline: baselineBytes,
      generated: generatedBytes,
      baselineFileName,
      generatedFileName,
    });
    const dimensions = result?.dimensions;
    if (!Array.isArray(dimensions) || dimensions.length !== 19
      || typeof result?.consistencyRate !== 'number' || !Array.isArray(result?.residuals)) {
      return emptyBenchmark('19 维基准结果格式非法：缺少 19 项 dimensions 或 consistencyRate/residuals');
    }
    return {
      computed: true,
      consistencyRate: result.consistencyRate,
      dimensions,
      residuals: result.residuals,
    };
  } catch (error) {
    const code = errorCodeOf(error);
    const detail = error instanceof Error ? error.message : String(error ?? '');
    return emptyBenchmark(`19 维基准失败${code === 'UNKNOWN' ? '' : `（${code}）`}：${detail || '未知错误'}`);
  }
}

/** 只评分一个项目：返回结构化结果（含 failureCodes），不抛异常。 */
export async function scoreBuildRound({ root, projectDir, roundId, runId, workspaceEdc, importer = null }) {
  const draftPath = locateRoundDraft({ workspaceEdc, roundId }).path;
  if (draftPath === null) {
    return {
      draft: { produced: false, path: null },
      baseline: null,
      alsDiff: { metrics: null, manifest: null, files: null, error: 'DRAFT_XML_MISSING' },
      diffTotal: null,
      benchmark19: emptyBenchmark(BENCHMARK_19_NOTE),
      failureCodes: ['DRAFT_XML_MISSING'],
    };
  }
  const draft = { produced: true, path: draftPath };
  const als = locateManualAls(join(projectDir, 'workspace', '2-ALS'));
  if (als.errorCode) {
    return {
      draft,
      baseline: null,
      alsDiff: { metrics: null, manifest: null, files: null, error: als.errorCode },
      diffTotal: null,
      benchmark19: emptyBenchmark(BENCHMARK_19_NOTE),
      failureCodes: [als.errorCode],
    };
  }
  let baselineBytes;
  let generatedBytes;
  try {
    baselineBytes = readFileSync(als.path);
    generatedBytes = readFileSync(draftPath);
  } catch (error) {
    const code = errorCodeOf(error) === 'UNKNOWN' ? 'SCORING_INPUT_UNREADABLE' : errorCodeOf(error);
    return {
      draft,
      baseline: null,
      alsDiff: { metrics: null, manifest: null, files: null, error: code },
      diffTotal: null,
      benchmark19: emptyBenchmark(BENCHMARK_19_NOTE),
      failureCodes: [code],
    };
  }
  const baseline = {
    path: als.path,
    sha256: createHash('sha256').update(baselineBytes).digest('hex'),
  };
  // A9：去占位——真实 runId 缺失、空白或 'scoring' 一律拒绝，不加载引擎、不写对照产物。
  const normalizedRunId = typeof runId === 'string' ? runId.trim() : '';
  if (!normalizedRunId || normalizedRunId === 'scoring') {
    return {
      draft,
      baseline,
      alsDiff: { metrics: null, manifest: null, files: null, error: 'RUN_ID_INVALID' },
      diffTotal: null,
      benchmark19: emptyBenchmark(BENCHMARK_19_NOTE),
      failureCodes: ['RUN_ID_INVALID'],
    };
  }
  const outDir = comparisonOutDirOf(workspaceEdc, roundId);
  try {
    mkdirSync(outDir, { recursive: true });
  } catch (error) {
    const code = errorCodeOf(error) === 'UNKNOWN' ? 'COMPARISON_DIR_FAILED' : errorCodeOf(error);
    return {
      draft,
      baseline,
      alsDiff: { metrics: null, manifest: null, files: null, error: code, outDir },
      diffTotal: null,
      benchmark19: emptyBenchmark(BENCHMARK_19_NOTE),
      failureCodes: [code],
    };
  }
  try {
    const engine = await loadEdcBuildEngine({ root, ...(importer ? { importer } : {}) });
    const result = await engine.alsDiffRound({
      roundId,
      runId: normalizedRunId,
      outDir,
      baseline: baselineBytes,
      generated: generatedBytes,
      baselineFileName: basename(als.path),
      generatedFileName: basename(draftPath),
    });
    const benchmark19 = await computeBenchmark19(engine, {
      baselineBytes,
      generatedBytes,
      baselineFileName: basename(als.path),
      generatedFileName: basename(draftPath),
    });
    return {
      draft,
      baseline,
      alsDiff: {
        metrics: result?.metrics ?? null,
        manifest: result?.manifest ?? null,
        files: result?.files ?? null,
        error: null,
        outDir,
      },
      diffTotal: result?.manifest?.differingTotal ?? null,
      benchmark19,
      failureCodes: [],
    };
  } catch (error) {
    const code = errorCodeOf(error);
    return {
      draft,
      baseline,
      alsDiff: {
        metrics: null,
        manifest: null,
        files: null,
        error: code,
        detail: error instanceof Error ? error.message : String(error ?? code),
        outDir,
      },
      diffTotal: null,
      benchmark19: emptyBenchmark(BENCHMARK_19_NOTE),
      failureCodes: [code],
    };
  }
}
