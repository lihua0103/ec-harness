/** CRF Matrix 工作簿（xlsx）解析：纯函数，产出矩阵行、表头与最新 Comments 列。
 *  列识别合同：第 1 列=表名；FormOID 列按表头 /^FormOID$/i；访视列=「Participant Identifier」
 *  到「Unscheduled Visit」（闭区间，大小写不敏感）；Comments 列=表头 'Comments' 或 /^Comments-\d{8}$/
 *  （按列位取最后一个为最新）。xlsx 解析复用仓库 @ec-clinical/platform-workbook 的出口，不引新依赖。 */
import { Workbook, WorkbookError } from '@ec-clinical/platform-workbook';
import { EdcBuildError } from '../errors.js';

/** 单个矩阵行：工作簿行号（裁决与对账用它追溯）、表名、FormOID、最新批注与被标记的访视。 */
export interface MatrixRow {
  row: number;
  formName: string;
  formOid: string;
  comments: string;
  /** 该行标记了访视的访视列名（按列序）。 */
  visits: string[];
}

export interface ParsedMatrix {
  rows: MatrixRow[];
  /** 第 1 行表头（按列序，去尾空白）。 */
  headers: string[];
  /** 最新的 Comments 列名；没有 Comments 列时为 null。 */
  latestCommentsColumn: string | null;
  visitColumns: string[];
}

const FORM_OID_HEADER = /^formoid$/i;
const VISIT_START = 'participant identifier';
const VISIT_END = 'unscheduled visit';
const COMMENTS_EXACT = /^comments$/i;
const COMMENTS_DATED = /^comments-\d{8}$/i;

function headerIndexOf(headers: string[], test: (header: string) => boolean): number {
  return headers.findIndex((header) => test(header));
}

/** 解析 CRF Matrix：只读第一个可见 sheet；表头不满足合同时 fail-closed（MATRIX_*）。 */
export async function parseMatrix(buffer: Buffer): Promise<ParsedMatrix> {
  let workbook: Workbook;
  try {
    workbook = await Workbook.open(buffer);
  } catch (error) {
    if (error instanceof WorkbookError) throw new EdcBuildError('MATRIX_PARSE_FAILED', `CRF Matrix 打开失败：${error.code}`);
    throw error;
  }
  try {
    const sheets = await workbook.listSheets();
    const sheet = sheets.find((entry) => entry.visibility === 'visible');
    if (!sheet) throw new EdcBuildError('MATRIX_PARSE_FAILED', 'CRF Matrix 没有可见工作表');
    const content = await workbook.readWorksheet(sheet.id);
    const grid = new Map<number, Map<number, string>>();
    for (const cell of content.cells) {
      const match = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/.exec(cell.ref);
      if (!match) continue;
      const rowNumber = Number(match[2]);
      const column = [...match[1]].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
      const rowMap = grid.get(rowNumber) ?? new Map<number, string>();
      rowMap.set(column, cell.value);
      grid.set(rowNumber, rowMap);
    }
    const headerRow = grid.get(1) ?? new Map<number, string>();
    const width = Math.max(0, ...[...headerRow.keys()]);
    const headers = Array.from({ length: width }, (_, index) => (headerRow.get(index + 1) ?? '').trim());
    const formOidColumn = headerIndexOf(headers, (header) => FORM_OID_HEADER.test(header));
    if (formOidColumn < 0) throw new EdcBuildError('MATRIX_FORMOID_COLUMN_MISSING', 'CRF Matrix 缺 FormOID 列');
    const visitStart = headerIndexOf(headers, (header) => header.toLowerCase() === VISIT_START);
    const visitEnd = headerIndexOf(headers, (header) => header.toLowerCase() === VISIT_END);
    if (visitStart < 0 || visitEnd < visitStart) {
      throw new EdcBuildError('MATRIX_VISIT_COLUMNS_MISSING', 'CRF Matrix 访视列必须从 Participant Identifier 到 Unscheduled Visit');
    }
    const visitColumns = headers.slice(visitStart, visitEnd + 1);
    const commentColumns = headers
      .map((header, index) => ({ header, index }))
      .filter(({ header }) => COMMENTS_EXACT.test(header) || COMMENTS_DATED.test(header));
    const latest = commentColumns.length ? headers[commentColumns[commentColumns.length - 1].index] : null;
    const latestIndex = commentColumns.length ? commentColumns[commentColumns.length - 1].index : -1;
    const rows: MatrixRow[] = [];
    const rowNumbers = [...grid.keys()].sort((a, b) => a - b);
    for (const rowNumber of rowNumbers) {
      if (rowNumber === 1) continue;
      const rowMap = grid.get(rowNumber)!;
      const formName = (rowMap.get(1) ?? '').trim();
      const formOid = (rowMap.get(formOidColumn + 1) ?? '').trim();
      // 空行（表名与 FormOID 都缺）跳过：分隔行、页脚不参与编译。
      if (!formName && !formOid) continue;
      const visits = visitColumns.filter((_, offset) => (rowMap.get(visitStart + offset + 1) ?? '').trim() !== '');
      const comments = latestIndex >= 0 ? (rowMap.get(latestIndex + 1) ?? '').trim() : '';
      rows.push({ row: rowNumber, formName, formOid, comments, visits });
    }
    return { rows, headers, latestCommentsColumn: latest, visitColumns };
  } finally {
    workbook.close();
  }
}
