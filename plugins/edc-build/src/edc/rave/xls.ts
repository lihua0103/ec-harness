/** Rave SpreadsheetML（Office 2003 XML）安全解析/写出。
 *  解析合同（K8）：Cell 列位必须按 ss:Index 位移——缺 Index 时取「上一格 Index+1」（不是 len+1），
 *  Index 递减/重复 fail-closed；空 Cell（无 Data 子元素）也占位推进列指针。
 *  写出合同：保留 23 个标准 Rave Architect sheet 名（CRFDraft…AnalytesInTheStudy），缺表按空表写出。
 *  解析用 fast-xml-parser（仓库既有依赖），带 DOCTYPE/ENTITY 拒绝防 XXE；processEntities:true
 *  让合法实体（&amp; 等）按 XML 规范解码一次，避免 emit 再转义造成双重转义损坏文本。 */
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { EdcBuildError } from '../../errors.js';

/** Rave Architect 标准下载 sheet 名（按标准顺序；Matrix1/Matrix2 是两个构建矩阵）。 */
export const RAVE_STANDARD_SHEETS: readonly string[] = [
  'CRFDraft', 'Forms', 'Fields', 'Folders', 'DataDictionaries', 'DataDictionaryEntries',
  'UnitDictionaries', 'UnitDictionaryEntries', 'Matrices', 'Matrix1#ALLCRF', 'Matrix2#UCRF',
  'Checks', 'CheckSteps', 'CheckActions', 'Derivations', 'DerivationSteps', 'LabVariableMappings',
  'CustomFunctions', 'EmailAlerts', 'CoderConfiguration', 'CoderSupplementalTerms',
  'CoderComponentTerms', 'Integrations', 'AnalytesInTheStudy',
];

export type SheetGrid = Record<string, string[][]>;

const XML_PARSER = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@', removeNSPrefix: true, parseTagValue: false, trimValues: false, parseAttributeValue: false, processEntities: true });

/** 单元格列位上界（Excel 列上限 16384）：ss:Index 无上界时巨值会把稀疏行撑成巨型数组（P-24），越界 fail-closed。 */
const MAX_CELL_INDEX = 16384;

function asArray<T>(value: T | T[] | undefined): T[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

/** SpreadsheetML Cell 内容：Data 可能是对象（带 @Type）或纯文本；空 Cell 占位返回 ''。 */
function cellText(cell: Record<string, unknown>): string {
  const data = cell['Data'];
  if (data === undefined || data === null) return '';
  if (typeof data === 'object' && !Array.isArray(data)) return String((data as Record<string, unknown>)['#text'] ?? '');
  if (Array.isArray(data)) {
    return data.map((entry) => (typeof entry === 'object' ? String((entry as Record<string, unknown>)['#text'] ?? '') : String(entry))).join('');
  }
  return String(data);
}

/** 解析 SpreadsheetML → {sheet 名: 行矩阵}。行矩阵的第 j 列按 ss:Index 位移对齐；越界补空串。 */
export function parseSpreadsheetML(buffer: Buffer): SheetGrid {
  const text = buffer.toString('utf8');
  if (/<!DOCTYPE|<!ENTITY/i.test(text) || XMLValidator.validate(text) !== true) {
    throw new EdcBuildError('ALS_XML_INVALID', '不是合法的 SpreadsheetML（或包含 DOCTYPE/ENTITY）');
  }
  const document = XML_PARSER.parse(text) as Record<string, unknown>;
  const workbook = document['Workbook'];
  if (!workbook || typeof workbook !== 'object') throw new EdcBuildError('ALS_XML_INVALID', '缺少 Workbook 根元素');
  const sheets: SheetGrid = {};
  for (const worksheet of asArray((workbook as Record<string, unknown>)['Worksheet'] as Record<string, unknown> | Record<string, unknown>[])) {
    const name = String((worksheet as Record<string, unknown>)['@Name'] ?? '');
    if (!name) throw new EdcBuildError('ALS_SHEET_NAME_MISSING', 'Worksheet 缺少 ss:Name');
    if (Object.hasOwn(sheets, name)) {
      throw new EdcBuildError(/^Matrix\d+#/.test(name) ? 'MATRIX_GRID_MISMATCH' : 'ALS_SHEET_DUPLICATE', `重复工作表：${name}`);
    }
    const table = (worksheet as Record<string, unknown>)['Table'] as Record<string, unknown> | undefined;
    const rows: string[][] = [];
    for (const row of asArray(table?.['Row'] as Record<string, unknown> | Record<string, unknown>[])) {
      const grid: string[] = [];
      let previous = 0;
      for (const cell of asArray(row['Cell'] as Record<string, unknown> | Record<string, unknown>[])) {
        // ss:Index 位移：缺 Index 取上一格 Index+1；空 Cell 也占位（推进列指针）；递减/重复/越上界 fail-closed。
        const declared = cell['@Index'];
        const index = declared !== undefined ? Number(declared) : previous + 1;
        if (!Number.isSafeInteger(index) || index < 1 || index > MAX_CELL_INDEX || index <= previous) {
          throw new EdcBuildError('ALS_CELL_INDEX_INVALID', `sheet「${name}」出现非法/回退/越界的 ss:Index：${String(declared)}（前一格 ${previous}，上限 ${MAX_CELL_INDEX}）`);
        }
        grid[index - 1] = cellText(cell);
        previous = index;
      }
      rows.push(grid);
    }
    sheets[name] = rows;
  }
  return sheets;
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function rowXml(row: string[]): string {
  // 去掉行尾空洞（SpreadsheetML 的行以最后一批非空 Cell 结束）。
  // 只去尾部空洞（undefined）；'' 是存在的空单元格，必须写出 <Cell/> 占位以保持列位。
  let end = row.length;
  while (end > 0 && row[end - 1] === undefined) end -= 1;
  // 行中空洞/空串写出为空 Cell 占位：解析侧按「上一格+1」推进列指针，列位因此保持。
  const cells = row
    .slice(0, end)
    .map((value) => (value === undefined || value === '' ? '<Cell/>' : `<Cell><Data ss:Type="String">${xmlEscape(value)}</Data></Cell>`))
    .join('');
  return `<Row>${cells}</Row>`;
}

function sheetXml(name: string, rows: string[][]): string {
  return `<Worksheet ss:Name="${xmlEscape(name)}"><Table>${rows.map(rowXml).join('')}</Table></Worksheet>`;
}

/** 写出 SpreadsheetML：总是包含全部标准 sheet 名（缺数据写空表），顺序按标准清单；
 *  清单之外的 sheet（如真实导出的 `Matrix<N>#<任意OID>` 网格）按给定顺序追加写出，绝不静默丢弃。 */
export function emitSpreadsheetML(sheets: SheetGrid): Buffer {
  const written = new Set<string>();
  const parts = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<?mso-application progid="Excel.Sheet"?>',
    '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">',
    ...RAVE_STANDARD_SHEETS.map((name) => {
      written.add(name);
      return sheetXml(name, sheets[name] ?? []);
    }),
  ];
  for (const [name, rows] of Object.entries(sheets)) {
    if (written.has(name)) continue;
    written.add(name);
    parts.push(sheetXml(name, rows));
  }
  parts.push('</Workbook>');
  return Buffer.from(parts.join('\n'), 'utf8');
}

/** 取指定 sheet 的列索引（按第 1 行表头，大小写不敏感）；缺列抛 ALS_COLUMN_MISSING，
 *  并提示「Rave 原生导出列名不符」的排查方向。 */
export function requiredColumn(grid: string[][], sheet: string, header: string, headers: string[]): number {
  const index = headers.findIndex((entry) => entry.toLowerCase() === header.toLowerCase());
  if (index < 0) {
    throw new EdcBuildError('ALS_COLUMN_MISSING', `sheet「${sheet}」缺列「${header}」（文件是 Rave 原生导出时列名可能不同，请核对真实导出表头，不按位置猜列）`);
  }
  return index;
}

/** 读取网格表头行（第 1 行，去尾空白）。 */
export function headerRow(grid: string[][], sheet: string): string[] {
  const row = grid[0];
  if (!row) throw new EdcBuildError('ALS_SHEET_EMPTY', `sheet「${sheet}」没有表头行`);
  return row.map((value) => (value ?? '').trim());
}
