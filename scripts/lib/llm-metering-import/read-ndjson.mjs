/** 计量代理 NDJSON 读取：逐行解析，坏行跳过并计数，按 at 的时间窗（闭区间）过滤。
 *  零依赖，只用 node: 内置模块；只读文件，无其他副作用。 */
import { readFileSync } from 'node:fs';

/** 读一个计量 NDJSON 文件。
 *
 *  @param filePath NDJSON 路径，每行一条 JSON 记录。
 *  @param window from / to 为 ISO 时间字符串（均可缺省）；记录的 at 按时间窗闭区间过滤。
 *  @returns records 通过过滤的记录；totalLines 非空行数；skippedMalformed 非 JSON、
 *  缺 at 或 at 解析不出时间的坏行数；skippedOutOfWindow 落在时间窗外的行数。 */
export function readNdjsonRecords(filePath, { from, to } = {}) {
  const text = readFileSync(filePath, 'utf8');
  const fromMs = from !== undefined ? Date.parse(from) : null;
  const toMs = to !== undefined ? Date.parse(to) : null;
  const records = [];
  let totalLines = 0;
  let skippedMalformed = 0;
  let skippedOutOfWindow = 0;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    totalLines += 1;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      skippedMalformed += 1;
      continue;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
      || typeof parsed.at !== 'string' || parsed.at.length === 0
      || !Number.isFinite(Date.parse(parsed.at))) {
      skippedMalformed += 1;
      continue;
    }
    const atMs = Date.parse(parsed.at);
    if ((fromMs !== null && atMs < fromMs) || (toMs !== null && atMs > toMs)) {
      skippedOutOfWindow += 1;
      continue;
    }
    records.push(parsed);
  }
  return { records, totalLines, skippedMalformed, skippedOutOfWindow };
}
