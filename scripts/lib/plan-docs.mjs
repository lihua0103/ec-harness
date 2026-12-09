// 需求书与开发计划的机器解析（plan-ledger 的唯一取数来源；禁止手写需求清单）。
//
// 取数范围（需求书 docs/clinical-doc/02-详细需求说明书.md）：
//   §2 平台级需求（5 列表，无「现状」列）、§3 分域功能需求（6 列表，域代码取域标题括号内的英文）、
//   §4 非功能需求（6 列表，无「验收要点」列，「度量」列即验收口径）。
//   附录 B 有同格式需求行，但只用于人读，**不**作为需求清单来源——本解析只认 §2/§3/§4 三个区间。
//   §6 批次表只用于交叉核对：「主验编号」支持「前缀-起 至 前缀-止」与「前缀-起 至 止」区间展开。
//
// 开发计划 docs/clinical-doc/03-详细开发计划.md：
//   `### B0 工单` 批次标题、`#### WP-01　冻结可复现工程基线`（编号与标题间是全角空格 U+3000）、
//   `主责：…　｜　预计实施：…　｜　验收依赖：…`（分隔符全角竖线，冒号可全角可半角）、
//   `**主责需求（N 项）。** ID、ID、…`、可选 `**关闭条件。** …`、§2 里程碑表。
//
// 列含义一律由表头文本映射得出，不写死列号。只认表格行：ID 形如 `前缀-两位序号`，前缀 2–4 位且以
// 字母开头（I18 域的前缀含数字，故为 `^[A-Z][A-Z0-9]{1,3}-\d{2}$`；§7 的 R01 等无连字符，不会误收）。

export const EXPECTED_TOTAL = 208; // 需求书 §6 合计行：208 项（126 / 74 / 8）。
export const VALID_BATCHES = ['B0', 'B1a', 'B1b', 'B1c', 'B2', 'B3', 'B4'];

const ID_PATTERN = /^[A-Z][A-Z0-9]{1,3}-\d{2}$/;
const WP_ID_PATTERN = /^WP-\d{2}$/;

/** 表头单元格前缀 → 语义列名；「度量」与「验收要点」都映射为验收口径。 */
const HEADER_COLUMNS = [
  ['编号', 'id'],
  ['需求', 'text'],
  ['度量', 'acceptance'],
  ['验收要点', 'acceptance'],
  ['优先级', 'priority'],
  ['批次', 'batch'],
  ['现状', 'historicalStatus'],
];

/** §6 批次表表头前缀 → 语义列名。 */
const BATCH_TABLE_COLUMNS = [
  ['主验批次', 'batch'],
  ['需求数', 'count'],
  ['P0', 'priorities'],
  ['主验编号', 'ids'],
  ['出口', 'exit'],
];

const splitRow = (line) => line.split('|').slice(1, -1).map((cell) => cell.trim());

/** 把表头行映射成 {语义列名: 列下标}；同一前缀只认第一次出现。 */
function mapColumns(cells, definitions) {
  const map = {};
  cells.forEach((cell, index) => {
    const hit = definitions.find(([prefix]) => cell.startsWith(prefix) && !Object.values(map).includes(index));
    if (hit) map[hit[1]] = index;
  });
  return map;
}

/** 找 `## <marker>` 章节行的 [start, end) 行区间；end 是下一个 `## ` 标题行或文件末尾。 */
function sectionRange(lines, marker) {
  const start = lines.findIndex((line) => marker.test(line));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^## /.test(lines[i])) { end = i; break; }
  }
  return [start, end];
}

/** 展开批次表「主验编号」一格：`A-01 至 A-05`、`A-01 至 05`、单个 `A-01`，以「、」分隔。 */
export function expandIdField(text) {
  const ids = [];
  for (const token of String(text).split('、').map((t) => t.trim()).filter(Boolean)) {
    const range = /^([A-Z][A-Z0-9]{1,3})-(\d{2})\s*至\s*(?:(\1)-(\d{2})|(\d{2}))$/.exec(token);
    if (range) {
      const start = Number(range[2]);
      const end = Number(range[4] ?? range[5]);
      for (let n = start; n <= end; n++) ids.push(`${range[1]}-${String(n).padStart(2, '0')}`);
    } else if (ID_PATTERN.test(token)) {
      ids.push(token);
    }
  }
  return ids;
}

const parsePriorities = (cell) => String(cell).split('/').map((part) => Number(part.trim()));

/** 解析需求书 §2/§3/§4，返回需求数组（文档行序）。 */
export function parseRequirements(text) {
  const lines = text.split(/\r?\n/);
  const requirements = [];
  const sections = [
    { marker: /^## 2\./, fixedDomain: 'PLT' }, // §2 平台级需求：编号即域代码 PLT。
    { marker: /^## 3\./, fixedDomain: null }, // §3 分域：域代码取 `### 3.x 名称（CODE）` 括号。
    { marker: /^## 4\./, fixedDomain: 'NFR' }, // §4 非功能需求。
  ];
  for (const section of sections) {
    const range = sectionRange(lines, section.marker);
    if (!range) throw new Error(`需求书缺少章节：${section.marker}`);
    const [start, end] = range;
    let domain = section.fixedDomain;
    let columns = null;
    for (let i = start; i < end; i++) {
      const line = lines[i];
      const domainMatch = /^###\s+3\.\d+\s+.*（([A-Z][A-Z0-9]{1,3})）\s*$/.exec(line);
      if (domainMatch) { domain = domainMatch[1]; continue; }
      if (!line.startsWith('|')) { columns = null; continue; } // 离开表格后表头失效，防误收散行。
      const cells = splitRow(line);
      if (cells.some((cell) => cell.startsWith('编号'))) { columns = mapColumns(cells, HEADER_COLUMNS); continue; }
      if (!columns || columns.id === undefined || columns.text === undefined
        || columns.priority === undefined || columns.batch === undefined) continue;
      const id = cells[columns.id] ?? '';
      if (!ID_PATTERN.test(id)) continue;
      requirements.push({
        id,
        domain: domain ?? '',
        text: cells[columns.text] ?? '',
        priority: cells[columns.priority] ?? '',
        batch: cells[columns.batch] ?? '',
        historicalStatus: columns.historicalStatus !== undefined ? (cells[columns.historicalStatus] ?? '') : null,
        acceptance: columns.acceptance !== undefined ? (cells[columns.acceptance] ?? '') : null,
        sourceLine: i + 1,
      });
    }
  }
  return requirements;
}

/** 解析需求书 §6 批次表。返回行数组（忽略「合计」行），并在数组上附带 `total` 与 `totalPriorities`。 */
export function parseBatchTable(text) {
  const lines = text.split(/\r?\n/);
  const range = sectionRange(lines, /^## 6\./);
  if (!range) throw new Error('需求书缺少 §6 批次表');
  const [start, end] = range;
  const rows = [];
  let total = null;
  let totalPriorities = null;
  let columns = null;
  for (let i = start; i < end; i++) {
    const line = lines[i];
    if (!line.startsWith('|')) { columns = null; continue; }
    const cells = splitRow(line);
    if (cells.some((cell) => cell.startsWith('主验批次'))) { columns = mapColumns(cells, BATCH_TABLE_COLUMNS); continue; }
    if (!columns || columns.batch === undefined) continue;
    const batchCell = cells[columns.batch] ?? '';
    if (batchCell === '合计') {
      total = Number(cells[columns.count]);
      totalPriorities = parsePriorities(cells[columns.priorities] ?? '');
      continue;
    }
    const batch = batchCell.split(/\s+/)[0] ?? '';
    if (!VALID_BATCHES.includes(batch)) continue;
    rows.push({
      batch,
      count: Number(cells[columns.count]),
      priorities: parsePriorities(cells[columns.priorities] ?? ''),
      ids: expandIdField(cells[columns.ids] ?? ''),
      exit: cells[columns.exit] ?? '',
    });
  }
  rows.total = total;
  rows.totalPriorities = totalPriorities;
  return rows;
}

/** 解析开发计划：21 个工作包（含批次、主责、排期、依赖、主责需求、关闭条件）与 §2 里程碑表。 */
export function parseDevPlan(text) {
  const lines = text.split(/\r?\n/);
  const wps = [];
  const milestones = [];
  let current = null;
  let batch = null;
  let inMilestoneTable = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const batchMatch = /^###\s+(\S+)\s+工单\s*$/.exec(line);
    if (batchMatch) { current = null; batch = batchMatch[1]; continue; }
    const wpMatch = /^####\s+(WP-\d{2})　(.+?)\s*$/.exec(line); // 编号与标题之间是全角空格 U+3000。
    if (wpMatch) {
      current = {
        id: wpMatch[1],
        title: wpMatch[2],
        batch: batch ?? null,
        owner: null,
        schedule: null,
        dependencies: [],
        mainRequirements: [],
        declaredCount: null,
        closeCondition: null,
        sourceLine: i + 1,
      };
      wps.push(current);
      continue;
    }
    if (current) {
      if (line.includes('主责') && line.includes('｜')) {
        const fields = {};
        for (const segment of line.split('｜')) {
          const colon = segment.search(/[：:]/);
          if (colon < 0) continue;
          fields[segment.slice(0, colon).trim()] = segment.slice(colon + 1).trim();
        }
        if (fields['主责']) current.owner = fields['主责'];
        if (fields['预计实施']) current.schedule = fields['预计实施'];
        if (fields['验收依赖'] !== undefined) {
          current.dependencies = fields['验收依赖'] === '无' ? [] : fields['验收依赖'].split('、').map((s) => s.trim()).filter(WP_ID_PATTERN.test.bind(WP_ID_PATTERN));
        }
      }
      const mainMatch = /^\*\*主责需求（(\d+)\s*项）。\*\*\s*(.*)$/.exec(line);
      if (mainMatch) {
        current.declaredCount = Number(mainMatch[1]);
        current.mainRequirements = mainMatch[2].replace(/。\s*$/, '').split('、').map((s) => s.trim()).filter((s) => ID_PATTERN.test(s));
      }
      const closeMatch = /^\*\*关闭条件。\*\*\s*(.*)$/.exec(line);
      if (closeMatch) current.closeCondition = closeMatch[1].trim();
    }
    // 里程碑表（表头含「批次与计划工作周」）；其余以 B 开头的表格行不属于里程碑表。
    if (line.startsWith('|')) {
      const cells = splitRow(line);
      if (cells.some((cell) => cell.includes('批次与计划工作周'))) { inMilestoneTable = true; continue; }
      if (inMilestoneTable) {
        const row = /^(B\d[a-z]?)\s*，\s*(.+)$/.exec(cells[0] ?? '');
        if (row && cells[1] !== undefined && cells[1] !== '') {
          milestones.push({ batch: row[1], weeks: row[2].trim(), count: Number(cells[1]) });
        }
      }
    } else if (line.trim()) {
      inMilestoneTable = false;
    }
  }
  return { wps, milestones };
}

/** 一致性校验：需求行、批次表、工作包三方互证。返回错误字符串数组（空数组 = 通过）。 */
export function checkConsistency(requirements, batchTable, plan) {
  const errors = [];
  // ① 需求 ID 唯一且总数等于合计行。
  const firstSeen = new Map();
  for (const req of requirements) {
    if (firstSeen.has(req.id)) errors.push(`需求 ID 重复：${req.id}（第 ${firstSeen.get(req.id)} 行与第 ${req.sourceLine} 行）`);
    else firstSeen.set(req.id, req.sourceLine);
  }
  if (requirements.length !== EXPECTED_TOTAL) {
    errors.push(`需求总数应为 ${EXPECTED_TOTAL}（需求书 §6 合计行），实际解析出 ${requirements.length} 项`);
  }
  if (batchTable.total !== null && batchTable.total !== undefined && batchTable.total !== EXPECTED_TOTAL) {
    errors.push(`批次表合计 ${batchTable.total} ≠ ${EXPECTED_TOTAL}`);
  }
  const knownIds = new Set(requirements.map((req) => req.id));
  // ② 批次合法性，并按批次分组。
  const byBatch = new Map();
  for (const req of requirements) {
    if (!VALID_BATCHES.includes(req.batch)) {
      errors.push(`${req.id}（第 ${req.sourceLine} 行）的批次「${req.batch}」不在 ${VALID_BATCHES.join('/')} 之内`);
      continue;
    }
    if (!byBatch.has(req.batch)) byBatch.set(req.batch, []);
    byBatch.get(req.batch).push(req);
  }
  // ③④ 每批次：需求行计数 = 批次表需求数 = 「主验编号」展开集合大小，且两个集合逐 ID 相等；P0/P1/P2 一致。
  for (const row of batchTable) {
    const reqs = byBatch.get(row.batch) ?? [];
    if (reqs.length !== row.count) {
      errors.push(`批次 ${row.batch}：需求行计数 ${reqs.length} ≠ 批次表需求数 ${row.count}`);
    }
    const reqIds = reqs.map((req) => req.id).sort();
    const tableIds = [...new Set(row.ids)].sort();
    if (tableIds.length !== row.ids.length) {
      errors.push(`批次 ${row.batch}：批次表「主验编号」展开后出现重复 ID`);
    }
    const mismatch = reqIds.length !== tableIds.length || reqIds.some((id, index) => id !== tableIds[index]);
    if (mismatch) {
      const onlyInTable = tableIds.filter((id) => !reqIds.includes(id));
      const onlyInReqs = reqIds.filter((id) => !tableIds.includes(id));
      errors.push(`批次 ${row.batch}：需求行与「主验编号」集合不一致；批次表多出：${onlyInTable.join('、') || '（无）'}；需求行多出：${onlyInReqs.join('、') || '（无）'}`);
    }
    const actual = { P0: 0, P1: 0, P2: 0 };
    for (const req of reqs) if (actual[req.priority] !== undefined) actual[req.priority] += 1;
    const [p0, p1, p2] = row.priorities;
    if (actual.P0 !== p0 || actual.P1 !== p1 || actual.P2 !== p2) {
      errors.push(`批次 ${row.batch}：P0/P1/P2 实际 ${actual.P0}/${actual.P1}/${actual.P2} ≠ 批次表 ${p0}/${p1}/${p2}`);
    }
  }
  for (const [batch, reqs] of byBatch) {
    if (!batchTable.some((row) => row.batch === batch)) {
      errors.push(`批次 ${batch} 有 ${reqs.length} 条需求行，但批次表中没有该批次`);
    }
  }
  // ⑤ 21 个工作包；声明数 = 解析数；主责需求并集恰为全部需求 ID 的一个划分。
  if (plan.wps.length !== 21) {
    errors.push(`工作包应为 21 个（WP-01 至 WP-21），实际解析出 ${plan.wps.length} 个`);
  }
  const ownerOf = new Map(); // 需求 ID → 工作包 ID。
  for (const wp of plan.wps) {
    if (wp.declaredCount !== null && wp.mainRequirements.length !== wp.declaredCount) {
      errors.push(`${wp.id}：主责需求解析出 ${wp.mainRequirements.length} 项，与声明的 ${wp.declaredCount} 项不符`);
    }
    for (const id of wp.mainRequirements) {
      if (ownerOf.has(id)) errors.push(`需求 ${id} 同时出现在 ${ownerOf.get(id)} 与 ${wp.id} 的主责需求里`);
      ownerOf.set(id, wp.id);
      if (!knownIds.has(id)) errors.push(`${wp.id} 的主责需求 ${id} 不是已登记需求`);
    }
  }
  const uncovered = requirements.filter((req) => !ownerOf.has(req.id)).map((req) => req.id);
  if (uncovered.length) errors.push(`以下 ${uncovered.length} 项需求没有被任何工作包主责：${uncovered.join('、')}`);
  // ⑥ 每个需求所在工作包的批次 = 该需求行的批次。
  const wpById = new Map(plan.wps.map((wp) => [wp.id, wp]));
  for (const req of requirements) {
    const wp = ownerOf.has(req.id) ? wpById.get(ownerOf.get(req.id)) : null;
    if (wp && wp.batch !== req.batch) {
      errors.push(`${req.id} 需求行批次 ${req.batch} ≠ ${wp.id} 所在批次标题 ${wp.batch}`);
    }
  }
  // ⑦ 工作包依赖图无环（顺带报出指向不存在工作包的依赖）。
  const dependencies = new Map(plan.wps.map((wp) => [wp.id, wp.dependencies]));
  for (const [wp, deps] of dependencies) {
    for (const dep of deps) {
      if (!dependencies.has(dep)) errors.push(`${wp} 的验收依赖 ${dep} 不是已定义的工作包`);
    }
  }
  const state = new Map(); // 1 = 在栈中，2 = 已完成。
  const stack = [];
  const visit = (id) => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) {
      const cycle = stack.slice(stack.indexOf(id)).concat(id);
      errors.push(`工作包依赖存在环：${cycle.join(' → ')}`);
      return;
    }
    state.set(id, 1);
    stack.push(id);
    for (const dep of dependencies.get(id) ?? []) if (dependencies.has(dep)) visit(dep);
    stack.pop();
    state.set(id, 2);
  };
  for (const id of dependencies.keys()) visit(id);
  return errors;
}
