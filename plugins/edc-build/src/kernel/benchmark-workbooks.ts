/** 19 维基准的工作簿入口（供脚本侧评分链路调用）：
 *  两侧输入与 alsDiffRound 一致（工作簿字节 Uint8Array 或 base64 字符串，可选文件名）；
 *  SpreadsheetML 直接解析（保留逻辑层/矩阵），其它格式先经 normalizeAlsWorkbook 规范化为
 *  Rave SpreadsheetML 再解析；两侧 BuildSpec 交给 benchmark。异常原样抛出，不吞错。 */
import { EdcBuildError } from '../errors.js';
import { decodeInput } from '../input.js';
import { edcBuildAdapterFor } from '../edc/registry.js';
import { benchmark, type BenchmarkResult } from './benchmark.js';
import { normalizeAlsWorkbook } from './design-compile/index.js';

const XML_SNIFF_BYTES = 512;

export interface BenchmarkWorkbooksInput {
  baseline: Uint8Array | string;
  generated: Uint8Array | string;
  baselineFileName?: string;
  generatedFileName?: string;
  edcFamily?: string;
}

function toBytes(value: Uint8Array | string, field: string): Buffer {
  if (typeof value === 'string') {
    if (!value.trim()) throw new EdcBuildError('BENCHMARK_INPUT_INVALID', `${field} 不能为空`);
    return decodeInput(value, 'BENCHMARK_INPUT_TOO_LARGE');
  }
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new EdcBuildError('BENCHMARK_INPUT_INVALID', `${field} 必须是工作簿字节或 base64 字符串`);
}

/** 去掉 UTF-8 BOM 与前导空白（XML 声明必须位于文档开头）。 */
function stripXmlPreamble(input: Uint8Array): Buffer {
  let offset = 0;
  if (input.length >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) offset = 3;
  while (offset < input.length) {
    const byte = input[offset];
    if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) offset += 1;
    else break;
  }
  return Buffer.from(input.subarray(offset));
}

/** 以内容嗅探是否已是 Rave SpreadsheetML（不看扩展名）。 */
function looksLikeSpreadsheetMl(input: Uint8Array): boolean {
  const head = stripXmlPreamble(input.subarray(0, XML_SNIFF_BYTES)).toString('utf8');
  return head.startsWith('<?xml') || /^<Workbook(?:\s|>)/.test(head);
}

async function toSpreadsheetMl(bytes: Buffer, fileName: string | undefined): Promise<Buffer> {
  if (looksLikeSpreadsheetMl(bytes)) return stripXmlPreamble(bytes);
  const normalized = await normalizeAlsWorkbook(bytes, fileName !== undefined ? { fileName } : undefined);
  return Buffer.from(normalized.alsBase64, 'base64');
}

/** 公开处理函数：两侧工作簿字节（或 base64）→ 19 维基准结果（a=当前/generated，b=基线/baseline）。 */
export async function benchmarkWorkbooks(input: BenchmarkWorkbooksInput): Promise<BenchmarkResult> {
  if (!input || typeof input !== 'object') {
    throw new EdcBuildError('BENCHMARK_INPUT_INVALID', '基准输入必须是对象');
  }
  const adapter = edcBuildAdapterFor(input.edcFamily?.trim() || 'rave');
  const baselineBytes = toBytes(input.baseline, 'baseline');
  const generatedBytes = toBytes(input.generated, 'generated');
  const baselineXml = await toSpreadsheetMl(baselineBytes, input.baselineFileName);
  const generatedXml = await toSpreadsheetMl(generatedBytes, input.generatedFileName);
  const baseline = await adapter.parseTemplate(baselineXml);
  const generated = await adapter.parseTemplate(generatedXml);
  return benchmark(generated, baseline);
}
