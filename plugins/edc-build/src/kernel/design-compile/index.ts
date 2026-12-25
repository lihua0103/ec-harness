/** 库设计草稿编译入口：
 *  - designToSpreadsheetML：设计 JSON → strict 校验 → BuildSpec → Rave SpreadsheetML；
 *  - normalizeAlsWorkbook：任意格式 ALS 工作簿 → readAlsWorkbook → 设计 JSON → lenient 校验 → 同一编译链。 */
import { createHash } from 'node:crypto';
import type { DesignCompileResult, DesignInput, NormalizeOptions } from './types.js';
import { validateDesign, type ValidationMode } from './validate.js';
import { designToBuildSpec } from './to-build-spec.js';
import { buildSpecToSpreadsheetML } from './emit-spreadsheet-ml.js';
import { readAndNormalizeAlsWorkbook } from './normalize.js';

export type {
  DesignCompileResult,
  DesignDictionaryMeta,
  DesignExtraField,
  DesignFieldMeta,
  DesignFolderMeta,
  DesignFormMeta,
  DesignInput,
  DesignMeta,
  DesignSpecSummary,
  DraftBuildSpec,
  NormalizeOptions,
  ValidatedDesign,
} from './types.js';

async function compileDesign(input: unknown, leadingWarnings: readonly string[], mode: ValidationMode): Promise<DesignCompileResult> {
  const validated = validateDesign(input, mode);
  const spec = designToBuildSpec(validated);
  const emitted = buildSpecToSpreadsheetML(spec, spec.designMeta);
  return {
    alsBase64: emitted.toString('base64'),
    sha256: createHash('sha256').update(emitted).digest('hex'),
    draftName: validated.draftName,
    specSummary: {
      forms: validated.forms.length,
      fields: validated.fields.length,
      folders: validated.folders.length,
      dictionaries: validated.dictionaries.length,
    },
    warnings: [...leadingWarnings, ...validated.warnings],
  };
}

/** 设计 JSON → Rave SpreadsheetML 草稿（strict 校验，失败抛 DESIGN_ 前缀 EdcBuildError）。 */
export async function designToSpreadsheetML(design: DesignInput): Promise<DesignCompileResult> {
  return compileDesign(design, [], 'strict');
}

/** 任意格式 ALS 工作簿 → 规范化的 Rave SpreadsheetML 草稿（lenient：只告警不丢对象）。 */
export async function normalizeAlsWorkbook(input: Uint8Array, options?: NormalizeOptions): Promise<DesignCompileResult> {
  const normalized = await readAndNormalizeAlsWorkbook(input, options);
  return compileDesign(normalized.design, normalized.warnings, 'lenient');
}
