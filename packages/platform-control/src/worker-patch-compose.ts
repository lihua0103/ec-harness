/** 同 bundle id 多份 patch 的键级深合并（控制面侧预合并）。
 *
 *  upstream harness 对同一 bundle id 的多份 patch 是整块替换——后一条目的 config 整体覆盖前一条
 *  （upstream/deepseek-harness-git/packages/boot/app-boot/src/index.ts:636 的 replacement 语义），
 *  因此部署 patch（如 cordis.patch.yml 的 scopes/storePath）与随单 patch（知识绑定 runBindingFile、
 *  复盘 reviewTools）同 id 时，后者会把前者的 config 冲掉。overlay 层叠顺序（upstream
 *  profile-context.ts:76-81，later wins）里我们只能控制传给 SDK 的 patches 数组，所以合并发生在
 *  控制面：worker 在把 patches 交给 harness 前，先按 id 把重复条目的 config 键级深合并成单条。
 *
 *  解析器是严格子集（写法以仓库真实 patch 文件为准）：顶层 `- id:` 条目列表、可选 `disabled:`
 *  布尔、`config:` 下内嵌 map；值只支持双引号字符串（JSON 转义）、true/false、数字、`[a, b]`
 *  流式数组、block 列表（元素为标量或映射，模型路由 patch 的 models 形状）与整行 `#` 注释、
 *  空行。遇到锚点 `&`/别名 `*`、多行标量
 *  `|`/`>`、单引号、流式 map `{}`、tab、行内注释等子集外语法一律抛错——绝不猜测，宁可不派发
 *  （失败关闭）；空文件（无任何条目）同样拒绝，与 upstream parsePatchList 对非数组输入的拒绝
 *  对齐。 */
import { readFile } from 'node:fs/promises';
import { PlatformError } from './registry.js';

/** patch 条目：id 必填；disabled 可选布尔；config 为内嵌 plain-data map（键级合并对象）。 */
export interface PatchEntry {
  id: string;
  disabled?: boolean;
  config?: PatchConfig;
}
export interface PatchConfig {
  [key: string]: PatchConfigValue;
}
export type PatchConfigValue = string | number | boolean | PatchConfigValue[] | PatchConfig;

interface SourceLine {
  indent: number;
  text: string;
  number: number;
}

const composeError = (message: string): PlatformError =>
  new PlatformError('WORKER_PATCH_COMPOSE_INVALID', message.slice(0, 2000));
const KEY_PATTERN = /^[A-Za-z0-9_.-]+$/;
const SAFE_PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PLAIN_NUMBER_PATTERN = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
const MAX_DEPTH = 64;

/** 丢弃空行与整行注释；任何 tab 字符都在子集外（tab 缩进无法与空格缩进安全混用）。 */
function significantLines(yamlText: string): SourceLine[] {
  const rawLines = yamlText.split('\n');
  const lines: SourceLine[] = [];
  for (let index = 0; index < rawLines.length; index++) {
    const raw = rawLines[index].replace(/\r$/, '');
    if (raw.includes('\t')) throw composeError(`第 ${index + 1} 行: 子集外语法（tab 字符）`);
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    lines.push({ indent: raw.length - raw.trimStart().length, text: trimmed, number: index + 1 });
  }
  return lines;
}

/** 拆 `key: value`：值缺失（`key:`）时 rest 为 undefined（块内嵌）。`key:value`（无空格）在子集外。 */
function splitPair(text: string, line: SourceLine): { key: string; rest: string | undefined } {
  const match = /^([A-Za-z0-9_.-]+):(?: (.*))?$/.exec(text);
  if (!match) throw composeError(`第 ${line.number} 行: 子集外语法（${text.slice(0, 60)}）`);
  return { key: match[1], rest: match[2] };
}

function parseInlineValue(text: string, where: string): PatchConfigValue {
  const value = text.trim();
  if (!value) throw composeError(`${where}: 空值`);
  if (value.startsWith('"')) {
    const match = /^"((?:[^"\\]|\\.)*)"$/.exec(value);
    if (!match) throw composeError(`${where}: 子集外语法（双引号字符串未整段闭合）`);
    try {
      return JSON.parse(`"${match[1]}"`) as string;
    } catch {
      throw composeError(`${where}: 双引号字符串转义不合法`);
    }
  }
  if (value.startsWith('[')) return parseFlowSequence(value, where);
  if (/^[&*|>{!'%#]/.test(value)) throw composeError(`${where}: 子集外语法（${value[0]} 开头不支持）`);
  if (/\s#/.test(value)) throw composeError(`${where}: 子集外语法（行内注释）`);
  if (/:(\s|$)/.test(value)) throw composeError(`${where}: 子集外语法（标量内嵌映射形状）`);
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (PLAIN_NUMBER_PATTERN.test(value)) return Number(value);
  return value;
}

/** 流式数组：逗号分隔（引号内逗号不切分），元素只允许标量。 */
function parseFlowSequence(value: string, where: string): PatchConfigValue[] {
  if (!value.endsWith(']')) throw composeError(`${where}: 子集外语法（流式数组未闭合）`);
  const inner = value.slice(1, -1);
  const items: string[] = [];
  let current = '';
  let inQuotes = false;
  let escaped = false;
  for (const char of inner) {
    if (escaped) {
      current += char;
      escaped = false;
    } else if (inQuotes) {
      current += char;
      if (char === '\\') escaped = true;
      else if (char === '"') inQuotes = false;
    } else if (char === '"') {
      inQuotes = true;
      current += char;
    } else if (char === ',') {
      items.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  if (inQuotes || escaped) throw composeError(`${where}: 子集外语法（流式数组引号未闭合）`);
  items.push(current.trim());
  if (items.length === 1 && items[0] === '') return [];
  return items.map((item) => {
    if (!item) throw composeError(`${where}: 流式数组含空元素`);
    if (item.startsWith('[') || item.startsWith('{')) throw composeError(`${where}: 流式数组元素不支持嵌套结构`);
    return parseInlineValue(item, where);
  });
}

/** 解析连续同缩进映射对；块内嵌（更深一层 map、同/更深缩进的 seq）递归消费。 */
function parseMapping(lines: SourceLine[], index: number, keyIndent: number, depth: number): { value: PatchConfig; next: number } {
  if (depth > MAX_DEPTH) throw composeError(`第 ${lines[index]?.number ?? '?'} 行: 嵌套过深`);
  const pairs: Array<[string, PatchConfigValue]> = [];
  let i = index;
  while (i < lines.length && lines[i].indent === keyIndent) {
    const line = lines[i];
    const pair = splitPair(line.text, line);
    if (pair.rest !== undefined) {
      pairs.push([pair.key, parseInlineValue(pair.rest, `第 ${line.number} 行`)]);
      i++;
      continue;
    }
    const next = lines[i + 1];
    if (next && next.indent > keyIndent && next.text.startsWith('- ')) {
      const seq = parseSequence(lines, i + 1, next.indent, depth + 1);
      pairs.push([pair.key, seq.value]);
      i = seq.next;
    } else if (next && next.indent > keyIndent) {
      const map = parseMapping(lines, i + 1, next.indent, depth + 1);
      pairs.push([pair.key, map.value]);
      i = map.next;
    } else if (next && next.indent === keyIndent && next.text.startsWith('- ')) {
      // YAML 允许 seq 项与父键同缩进（`scopes:\n- a`）。
      const seq = parseSequence(lines, i + 1, keyIndent, depth + 1);
      pairs.push([pair.key, seq.value]);
      i = seq.next;
    } else {
      throw composeError(`第 ${line.number} 行: 键 ${pair.key} 缺值（子集不支持空值）`);
    }
  }
  if (i < lines.length && lines[i].indent > keyIndent) {
    throw composeError(`第 ${lines[i].number} 行: 缩进不一致`);
  }
  return { value: pairsToMap(pairs, `第 ${lines[index]?.number ?? '?'} 行`), next: i };
}

/** block 列表：项允许标量或映射（`- key: value` 后续键与首键内容列对齐，块值走 parseBlockValue；
 *  模型路由 patch 的 providers.*.models 形状）。流式 `[`/`{` 项仍在子集外。 */
function parseSequence(lines: SourceLine[], index: number, itemIndent: number, depth: number): { value: PatchConfigValue[]; next: number } {
  if (depth > MAX_DEPTH) throw composeError(`第 ${lines[index]?.number ?? '?'} 行: 嵌套过深`);
  const items: PatchConfigValue[] = [];
  let i = index;
  while (i < lines.length && lines[i].indent === itemIndent && lines[i].text.startsWith('- ')) {
    const item = lines[i];
    const content = item.text.slice(2).trim();
    if (!content) throw composeError(`第 ${item.number} 行: 列表项为空`);
    if (content.startsWith('[') || content.startsWith('{')) {
      throw composeError(`第 ${item.number} 行: 子集外语法（列表项不支持嵌套结构）`);
    }
    if (/^([A-Za-z0-9_.-]+):(?: |$)/.test(content)) {
      // 映射项：首键在 `- ` 行上，续键缩进对齐首键内容列（itemIndent + 2 + 首键前导空格）。
      const keyIndent = itemIndent + 2 + (content.length - content.trimStart().length);
      const pair = splitPair(content, item);
      const firstPairs: Array<[string, PatchConfigValue]> = [];
      let next = i + 1;
      if (pair.rest !== undefined) {
        firstPairs.push([pair.key, parseInlineValue(pair.rest, `第 ${item.number} 行`)]);
      } else {
        // 首键缺值（`- key:`）时块内嵌，与顶层条目首键同形状。
        const parsed = parseBlockValue(lines, next, keyIndent, depth + 1, pair.key, item);
        firstPairs.push([pair.key, parsed.value]);
        next = parsed.next;
      }
      const rest = parseMapping(lines, next, keyIndent, depth + 1);
      items.push(pairsToMap([...firstPairs, ...restPairs(rest.value)], `第 ${item.number} 行`));
      i = rest.next;
      continue;
    }
    items.push(parseInlineValue(content, `第 ${item.number} 行`));
    i++;
  }
  if (i < lines.length && lines[i].indent > itemIndent) {
    throw composeError(`第 ${lines[i].number} 行: 列表项缩进不一致`);
  }
  return { value: items, next: i };
}

function pairsToMap(pairs: Array<[string, PatchConfigValue]>, where: string): PatchConfig {
  const map: PatchConfig = {};
  for (const [key, value] of pairs) {
    if (key in map) throw composeError(`${where}: 键 ${key} 重复`);
    map[key] = value;
  }
  return map;
}

/** 解析顶层条目列表；条目键封闭为 id/disabled/config，其余一律拒绝。 */
export function parsePatchEntries(yamlText: string): PatchEntry[] {
  const lines = significantLines(yamlText);
  if (lines.length === 0) throw composeError('patch 文件没有任何条目');
  const entries: PatchEntry[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.indent !== 0 || !line.text.startsWith('- ')) {
      throw composeError(`第 ${line.number} 行: 顶层必须是 "- id: ..." 条目列表`);
    }
    const body = line.text.slice(2);
    const keyIndent = line.indent + 2 + (body.length - body.trimStart().length);
    const first = splitPair(body.trimStart(), line);
    const firstPairs: Array<[string, PatchConfigValue]> = first.rest !== undefined
      ? [[first.key, parseInlineValue(first.rest, `第 ${line.number} 行`)]]
      : [];
    let next = i + 1;
    if (first.rest === undefined) {
      // `- id:` 后接块内嵌的情况（条目首键带块值；真实文件均为单行形状，仍如实支持）。
      const parsed = parseBlockValue(lines, i + 1, keyIndent, 1, first.key, line);
      firstPairs.push([first.key, parsed.value]);
      next = parsed.next;
    }
    const rest = parseMapping(lines, next, keyIndent, 1);
    const entry: PatchEntry = { id: '' };
    let disabled: boolean | undefined;
    let config: PatchConfig | undefined;
    const seenKeys = new Set<string>();
    for (const [key, value] of [...firstPairs, ...restPairs(rest.value)]) {
      if (seenKeys.has(key)) throw composeError(`第 ${line.number} 行: 条目键 ${key} 重复`);
      seenKeys.add(key);
      if (key === 'id') {
        if (typeof value !== 'string' || !value) throw composeError(`第 ${line.number} 行: 条目 id 必须是非空字符串`);
        entry.id = value;
      } else if (key === 'disabled') {
        if (typeof value !== 'boolean') throw composeError(`第 ${line.number} 行: 条目 disabled 必须是布尔`);
        disabled = value;
      } else if (key === 'config') {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          throw composeError(`第 ${line.number} 行: 条目 config 必须是映射`);
        }
        config = value;
      } else {
        throw composeError(`第 ${line.number} 行: 条目键 ${key} 在子集外（只支持 id/disabled/config）`);
      }
    }
    if (disabled !== undefined) entry.disabled = disabled;
    if (config !== undefined) entry.config = config;
    if (!entry.id) throw composeError(`第 ${line.number} 行: 条目缺 id`);
    entries.push(entry);
    i = rest.next;
  }
  return entries;
}

/** 条目首键缺值时的块内嵌分发（map 或 seq；首键 config 的真实形状）。 */
function parseBlockValue(
  lines: SourceLine[],
  index: number,
  keyIndent: number,
  depth: number,
  key: string,
  line: SourceLine,
): { value: PatchConfigValue; next: number } {
  const next = lines[index];
  if (next && next.indent > keyIndent && next.text.startsWith('- ')) return parseSequence(lines, index, next.indent, depth);
  if (next && next.indent > keyIndent) return parseMapping(lines, index, next.indent, depth);
  if (next && next.indent === keyIndent && next.text.startsWith('- ')) return parseSequence(lines, index, keyIndent, depth);
  throw composeError(`第 ${line.number} 行: 键 ${key} 缺值（子集不支持空值）`);
}

const restPairs = (config: PatchConfig): Array<[string, PatchConfigValue]> => Object.entries(config);

const isPlainObject = (value: PatchConfigValue): value is PatchConfig =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 键级深合并：两侧都是映射才递归；数组与标量按后者整值覆盖。 */
function deepMergeConfig(base: PatchConfig, over: PatchConfig): PatchConfig {
  const merged: PatchConfig = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const existing = merged[key];
    merged[key] = isPlainObject(existing) && isPlainObject(value) ? deepMergeConfig(existing, value) : value;
  }
  return merged;
}

/** 同 id 条目组按顺序合并：disabled 后者声明才覆盖；config 键级深合并。 */
function mergeEntryGroup(entries: readonly PatchEntry[]): PatchEntry {
  const merged: PatchEntry = { id: entries[0].id };
  for (const entry of entries) {
    if (entry.disabled !== undefined) merged.disabled = entry.disabled;
    if (entry.config) merged.config = merged.config ? deepMergeConfig(merged.config, entry.config) : entry.config;
  }
  return merged;
}

const sortedEntries = (config: PatchConfig): Array<[string, PatchConfigValue]> =>
  Object.entries(config).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

function serializeScalar(value: PatchConfigValue, where: string): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw composeError(`${where}: 序列化不支持非有限数字`);
    return String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  throw composeError(`${where}: 序列化不支持嵌套标量位`);
}

/** 序列化映射（键名字典序）；数组用 block 列表（空数组用流式 `[]`），标量项单行、映射项首键
 *  跟在 `- ` 后、续键对齐首键内容列（与 parseSequence 接受的形状互逆），嵌套映射缩进递进。 */
function serializeMapping(config: PatchConfig, depth: number, where: string): string[] {
  const pad = '  '.repeat(depth);
  const lines: string[] = [];
  for (const [key, value] of sortedEntries(config)) {
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${pad}${key}: []`);
        continue;
      }
      lines.push(`${pad}${key}:`);
      for (const item of value) {
        if (isPlainObject(item)) {
          const child = serializeMapping(item, depth + 1, `${where} ${key}[]`);
          if (child.length === 0) throw composeError(`${where} ${key}: 序列化不支持空映射列表项`);
          lines.push(`${pad}  - ${child[0].slice(pad.length + 2)}`);
          for (const line of child.slice(1)) lines.push(`  ${line}`);
        } else {
          lines.push(`${pad}  - ${serializeScalar(item, `${where} ${key}`)}`);
        }
      }
    } else if (isPlainObject(value)) {
      const child = serializeMapping(value, depth + 1, `${where} ${key}`);
      if (child.length === 0) throw composeError(`${where} ${key}: 序列化不支持空映射`);
      lines.push(`${pad}${key}:`, ...child);
    } else {
      lines.push(`${pad}${key}: ${serializeScalar(value, where)}`);
    }
  }
  return lines;
}

/** 合并结果序列化成 patch 文件文本（稳定键序：条目键 id, disabled, config；config 内按键名字典序）。 */
export function mergedPatchYaml(entries: readonly PatchEntry[]): string {
  const lines: string[] = [];
  for (const entry of entries) {
    lines.push(`- id: ${SAFE_PLAIN_ID.test(entry.id) ? entry.id : JSON.stringify(entry.id)}`);
    if (entry.disabled !== undefined) lines.push(`  disabled: ${entry.disabled ? 'true' : 'false'}`);
    if (entry.config) lines.push('  config:', ...serializeMapping(entry.config, 2, 'config'));
  }
  return `${lines.join('\n')}\n`;
}

/** 读全部 patch 文件 → 解析 → 按 id 分组；无同 id 重复时返回 null（调用方照旧传原路径，零行为
 *  变化）。有重复时产出合并后 YAML（单文档携带全部条目：按首次出现顺序，同 id 组深合并）。 */
export async function composePatches(paths: readonly string[]): Promise<string[] | null> {
  if (paths.length === 0) return null;
  const parsed: PatchEntry[][] = [];
  for (const path of paths) {
    let yamlText: string;
    try {
      yamlText = await readFile(path, 'utf8');
    } catch (error) {
      throw composeError(`patch 文件无法读取 ${path}：${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      parsed.push(parsePatchEntries(yamlText));
    } catch (error) {
      if (error instanceof PlatformError) throw composeError(`${path}: ${error.message}`);
      throw error;
    }
  }
  const order: string[] = [];
  const groups = new Map<string, PatchEntry[]>();
  for (const entries of parsed) {
    for (const entry of entries) {
      const group = groups.get(entry.id);
      if (group) group.push(entry);
      else {
        groups.set(entry.id, [entry]);
        order.push(entry.id);
      }
    }
  }
  if (order.every((id) => groups.get(id)!.length === 1)) return null;
  return [mergedPatchYaml(order.map((id) => mergeEntryGroup(groups.get(id)!)))];
}
