/** edc_build_from_design / edc_build_als_normalize 处理函数：调设计编译内核，给 outDir 时落盘草稿 XML。 */
import { EdcBuildError } from '../../errors.js';
import {
  designToSpreadsheetML,
  normalizeAlsWorkbook,
  type DesignCompileResult,
  type DesignInput,
} from '../design-compile/index.js';
import { resolveInputSource } from './input-source.js';
import { resolveWorkspaceOutputDir, writeDraftXml } from './output-file.js';

function compileEnvelope(result: DesignCompileResult, filePath: string | undefined): Record<string, unknown> {
  return {
    ok: true,
    code: 'OK',
    alsBase64: result.alsBase64,
    sha256: result.sha256,
    draftName: result.draftName,
    specSummary: result.specSummary,
    warnings: result.warnings,
    ...(filePath !== undefined ? { filePath } : {}),
  };
}

function requireArgsObject(args: unknown, code: string): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new EdcBuildError(code, '参数必须是对象');
  }
  return args as Record<string, unknown>;
}

function validatedOutDir(outDir: unknown): string | undefined {
  if (outDir === undefined) return undefined;
  if (typeof outDir !== 'string' || !outDir.trim()) {
    throw new EdcBuildError('OUTPUT_DIR_INVALID', 'outDir 必须是非空字符串路径');
  }
  return resolveWorkspaceOutputDir(outDir.trim());
}

export async function executeFromDesignTool(args: unknown): Promise<Record<string, unknown>> {
  const record = requireArgsObject(args, 'DESIGN_INPUT_INVALID');
  const design = record.design;
  if (!design || typeof design !== 'object' || Array.isArray(design)) {
    throw new EdcBuildError('DESIGN_INPUT_INVALID', 'design 必填且必须是设计 JSON 对象');
  }
  const outDir = validatedOutDir(record.outDir);
  const result = await designToSpreadsheetML(design as DesignInput);
  const filePath = writeDraftXml(outDir, result.draftName, Buffer.from(result.alsBase64, 'base64'));
  return compileEnvelope(result, filePath);
}

export async function executeAlsNormalizeTool(args: unknown): Promise<Record<string, unknown>> {
  const record = requireArgsObject(args, 'ALS_INPUT_INVALID');
  const source = resolveInputSource(record.workbook, 'workbook', 'ALS_INPUT_TOO_LARGE');
  const outDir = validatedOutDir(record.outDir);
  const result = await normalizeAlsWorkbook(
    source.bytes,
    source.fileName !== undefined ? { fileName: source.fileName } : undefined,
  );
  const filePath = writeDraftXml(outDir, result.draftName, Buffer.from(result.alsBase64, 'base64'));
  return compileEnvelope(result, filePath);
}
