/** EL14ALS3B1 只读证据核对工具执行核：真实 ALS 字节 ↔ 外部独立期望 JSON。
 *  - 纯只读：不写盘、不激活、不改权限；formalAcceptance 恒为 false，不得据此激活或作为正式验收。
 *  - 差异存在时 ok=false（不得报对账成功）；取消/畸形输入显式拒绝且不回显原文。
 *  - 复用 decodeInput 输入上限；期望 JSON 独立大小上限；逐 sheet 保留 matrixOid、五项计数与一致率；
 *    差异/未核项超限截断并附总数与 truncated 标记。 */
import { createHash } from 'node:crypto';
import { EdcBuildError } from '../../errors.js';
import { decodeInput } from '../../input.js';
import { verifyAlsEvidenceSpreadsheetMl } from './als-evidence-compare.js';
import type {
  AlsEvidenceDifference,
  AlsEvidenceExpectation,
  AlsEvidenceReport,
  AlsEvidenceSource,
} from './als-evidence-types.js';

export const MAX_EXPECTATION_JSON_BYTES = 2 * 1024 * 1024;
export const MAX_EVIDENCE_DIFFERENCES = 500;
export const MAX_EVIDENCE_UNVERIFIED = 500;

export interface AlsEvidenceVerifyToolArgs {
  alsBase64: string;
  expectationJson: string;
}

export interface AlsEvidenceVerifySheetSummary {
  sheet: string;
  matrixOid?: string;
  total: number;
  matched: number;
  mismatched: number;
  missing: number;
  extra: number;
  unverified: number;
  consistencyRate: number | null;
  differences: readonly AlsEvidenceDifference[];
  differencesTotal: number;
  unverifiedItems: readonly string[];
  unverifiedItemsTotal: number;
}

export interface AlsEvidenceVerifyToolResult {
  ok: boolean;
  formalAcceptance: false;
  notice: string;
  sheetId?: string;
  source: AlsEvidenceSource;
  expectation: { bytes: number; sha256: string };
  sheets: readonly AlsEvidenceVerifySheetSummary[];
  differences: readonly AlsEvidenceDifference[];
  differencesTotal: number;
  unverified: readonly string[];
  unverifiedTotal: number;
  truncated: { differences: boolean; unverified: boolean; sheets: boolean };
}

function checkAborted(signal?: AbortSignal): void {
  signal?.throwIfAborted();
}

function digestOf(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function parseExpectationJson(value: unknown): { expectation: AlsEvidenceExpectation; bytes: number; sha256: string } {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (normalized === '') {
    throw new EdcBuildError('ALS_EVIDENCE_EXPECTATION_EMPTY', '期望 JSON 为空');
  }
  const bytes = Buffer.byteLength(normalized, 'utf8');
  if (bytes > MAX_EXPECTATION_JSON_BYTES) {
    throw new EdcBuildError('ALS_EVIDENCE_EXPECTATION_TOO_LARGE', `期望 JSON ${bytes} 字节，超出 ${MAX_EXPECTATION_JSON_BYTES} 上限`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(normalized);
  } catch {
    // 不回显 JSON.parse 原文片段与输入内容（脱敏拒）。
    throw new EdcBuildError('ALS_EVIDENCE_EXPECTATION_JSON_INVALID', '期望 JSON 不是合法 JSON（不回显原文）');
  }
  return { expectation: parsed as AlsEvidenceExpectation, bytes, sha256: digestOf(normalized) };
}

export function summarizeAlsEvidenceVerifyReport(
  report: AlsEvidenceReport,
  expectation: { bytes: number; sha256: string },
): AlsEvidenceVerifyToolResult {
  let diffBudget = MAX_EVIDENCE_DIFFERENCES;
  let unverifiedBudget = MAX_EVIDENCE_UNVERIFIED;
  let sheetsTruncated = false;
  const sheets: AlsEvidenceVerifySheetSummary[] = report.sheets.map((sheet) => {
    const differences = sheet.differences.slice(0, Math.max(0, diffBudget));
    diffBudget -= differences.length;
    const unverifiedItems = sheet.unverifiedItems.slice(0, Math.max(0, unverifiedBudget));
    unverifiedBudget -= unverifiedItems.length;
    if (differences.length < sheet.differences.length || unverifiedItems.length < sheet.unverifiedItems.length) {
      sheetsTruncated = true;
    }
    return {
      sheet: sheet.sheet,
      ...(sheet.matrixOid !== undefined ? { matrixOid: sheet.matrixOid } : {}),
      total: sheet.total,
      matched: sheet.matched,
      mismatched: sheet.mismatched,
      missing: sheet.missing,
      extra: sheet.extra,
      unverified: sheet.unverified,
      consistencyRate: sheet.consistencyRate,
      differences,
      differencesTotal: sheet.differences.length,
      unverifiedItems,
      unverifiedItemsTotal: sheet.unverifiedItems.length,
    };
  });
  const differences = report.differences.slice(0, MAX_EVIDENCE_DIFFERENCES);
  const unverified = report.unverified.slice(0, MAX_EVIDENCE_UNVERIFIED);
  const notice = report.ok
    ? '证据逐表核对一致；外部期望来源未核：formalAcceptance=false，不得据此激活或作为正式验收。'
    : '证据存在差异或未核项：不得报对账成功；formalAcceptance=false，不得据此激活或作为正式验收。';
  return {
    ok: report.ok,
    formalAcceptance: false,
    notice,
    ...(report.sheetId !== undefined ? { sheetId: report.sheetId } : {}),
    source: report.source,
    expectation,
    sheets,
    differences,
    differencesTotal: report.differences.length,
    unverified,
    unverifiedTotal: report.unverified.length,
    truncated: {
      differences: report.differences.length > differences.length,
      unverified: report.unverified.length > unverified.length,
      sheets: sheetsTruncated,
    },
  };
}

/** 真实执行入口：仅解析与对账，不落盘、不修改任何状态。 */
export function executeAlsEvidenceVerifyTool(
  args: AlsEvidenceVerifyToolArgs,
  signal?: AbortSignal,
): AlsEvidenceVerifyToolResult {
  checkAborted(signal);
  const expected = parseExpectationJson(args.expectationJson);
  checkAborted(signal);
  const alsBuffer = decodeInput(args.alsBase64, 'ALS_INPUT_TOO_LARGE');
  checkAborted(signal);
  let report: AlsEvidenceReport;
  try {
    report = verifyAlsEvidenceSpreadsheetMl(alsBuffer, expected.expectation);
  } catch (error) {
    if (error instanceof EdcBuildError) {
      throw new EdcBuildError(error.code, '输入畸形或未通过证据校验，已脱敏拒绝（不回显原文）');
    }
    throw error;
  }
  checkAborted(signal);
  return summarizeAlsEvidenceVerifyReport(report, { bytes: expected.bytes, sha256: expected.sha256 });
}
