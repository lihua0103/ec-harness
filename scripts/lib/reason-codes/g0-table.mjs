// FAL-14：从 G0 登记册 markdown 解析 §3「失败码统一登记」表。
// 表头列为「失败码 | 语义 | HTTP」；一个失败码单元格可能用 ` / ` 并列多个码，需拆成多行。

/** 单元格内并列码拆成多行；语义/HTTP 的段数与码数一致时按位配对，否则整格照抄。 */
function splitCombinedRow(codeCell, semanticsCell, httpCell) {
  const codes = codeCell.split('/').map((code) => code.replace(/`/g, '').trim()).filter(Boolean);
  const semanticsParts = semanticsCell.split('/').map((part) => part.trim());
  const httpParts = httpCell.split('/').map((part) => part.trim());
  return codes.map((code, index) => ({
    code,
    semantics: semanticsParts.length === codes.length ? semanticsParts[index] : semanticsCell,
    http: httpParts.length === codes.length ? httpParts[index] : httpCell,
  }));
}

/** parseFailureCodeTable(markdown)：定位含「失败码统一登记」的二级标题及其后的表格，
 *  解析为 [{ code, semantics, http }]；跳过表头与分隔行，找不到表格时返回空数组。 */
export function parseFailureCodeTable(markdown) {
  const lines = markdown.split(/\r?\n/);
  const headingIndex = lines.findIndex((line) => /^##\s+3\..*失败码统一登记/.test(line));
  if (headingIndex < 0) return [];
  const rows = [];
  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^##\s/.test(line)) break;
    if (!line.startsWith('|')) {
      if (rows.length > 0) break;
      continue;
    }
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 3) continue;
    // 表头行与 |---| 分隔行都不产出行。
    if (cells[0] === '失败码' || /^:?-{3,}:?$/.test(cells[0])) continue;
    rows.push(...splitCombinedRow(cells[0], cells[1], cells[2]));
  }
  return rows;
}
