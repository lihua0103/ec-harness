/** 编译内核：MatrixRow[]＋RowRuling[]＋参考 ALS（经适配器解析所得 BuildSpec）→ BuildSpec。
 *  kind 语义：M=按 OID 整表迁移（OID 沿用参考库，豁免长度检查）；C=按 src 跨 OID 同义迁移（新建 OID）；
 *  X=同义但参考库无同名表（同样必须给 src）；N=无参考新建空表（只在显式声明时使用）。
 *  无裁决的行默认 kind='M'：按 OID 与参考 ALS 对齐，不虚构空表。全部 fail-closed：缺来源、OID 超 8 直接抛。
 *  logicMode：draft 应用草稿阶段规范（K1–K7）；full=纯克隆，不应用任何草稿阶段规范、不迁移逻辑层——
 *  参考库带任何逻辑/编码/Lab/Email 配置时直接抛 LOGIC_MIGRATION_NOT_IMPLEMENTED（守卫在内核，G1）。
 *  draft 模式下参考库带逻辑层是有意不带：计数写入 spec.notes（G2），不静默。
 *  structural（对账专用）：只编结构层（表单/字段/码表/矩阵＋裁决与 op），不涉及逻辑层、不应用规范——
 *  对账不得经过任何会丢逻辑的路径（G3）。
 *  date 契约 yyyy-mm-dd：提供但不合契约抛 DRAFT_META_INVALID；未提供则 DraftName 留空并记 notes（不造数）。 */
import { assertMatrixIdentity, matrixGridPresent, assertNewOid, emptyDraftMeta, type BuildSpec, type FormSpec, type LogicMode, type MatrixSpec } from '../model/build-spec.js';
import type { MatrixRow } from '../model/matrix.js';
import { normalizeRulings, type RowRuling, type RulingKind } from '../model/rulings.js';
import { applyRulingOps, droppedRows } from './ops.js';
import { applyConventions, draftNameOf, folderOidOf, isAllMatrix } from './conventions.js';
import { EdcBuildError } from '../errors.js';

export interface CompileInput {
  project: string;
  logicMode: LogicMode;
  edcFamily: string;
  /** 缺省 '1'。 */
  draftVersion?: string;
  /** yyyy-mm-dd 契约：提供但不合契约抛 DRAFT_META_INVALID；未提供 → DraftName 留空并记 notes。 */
  date?: string;
  /** 对账专用：只编结构层，不应用规范、不写 DraftName、不做逻辑层守卫/计数。 */
  structural?: boolean;
  /** 访视列名 → 已存在于 Folders 的夹 OID：仅为参考库网格里没有的新表单落位（一.4）。 */
  visitFolderMap?: Record<string, string>;
  /** 只应用指定 id 的规范（对账 expected：K2/K3/K4/K5/K7，不含逻辑层与草稿元数据）。 */
  conventionsOnly?: readonly string[];
}

function referenceForm(reference: BuildSpec | null, oid: string): FormSpec {
  const form = reference?.forms.find((entry) => entry.oid === oid);
  if (!form) throw new EdcBuildError('RULING_SOURCE_MISSING', `参考 ALS 中找不到表单 ${oid}`);
  return form;
}

function cloneForm(form: FormSpec, overrides?: Partial<FormSpec>): FormSpec {
  return { ...form, ...overrides, fields: form.fields.map((field) => ({ ...field })) };
}

/** 从表名/行合成一个 ≤8 的大写域式 OID（N 行缺 FormOID 时的兜底；对账侧也用它对齐行号）。 */
export function deriveOid(row: MatrixRow): string {
  const source = (row.formOid || row.formName).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!source) throw new EdcBuildError('MATRIX_FORM_OID_MISSING', `行 ${row.row} 既无 FormOID 也无表名，无法合成 OID`);
  return source.slice(0, 8);
}

function logicCounts(reference: BuildSpec | null): { checks: number; derivations: number; customFunctions: number; coder: number; lab: number; email: number; total: number } {
  const logic = reference?.draftMeta.logic ?? { checks: [], derivations: [], customFunctions: [], coderTerms: [], labMappings: [], emailAlerts: [] };
  const counts = {
    checks: logic.checks.length, derivations: logic.derivations.length, customFunctions: logic.customFunctions.length,
    coder: logic.coderTerms.length, lab: logic.labMappings.length, email: logic.emailAlerts.length,
  };
  return { ...counts, total: counts.checks + counts.derivations + counts.customFunctions + counts.coder + counts.lab + counts.email };
}

/** 编译：不做 IO；rulings 接受 unknown（内部归一化，非法即抛）。 */
export function compile(rows: readonly MatrixRow[], rulingsInput: unknown, reference: BuildSpec | null, input: CompileInput): BuildSpec {
  const rulings: RowRuling[] = normalizeRulings(rulingsInput);
  const skip = droppedRows(rulings);
  const structural = input.structural === true;
  const draftVersion = input.draftVersion?.trim() || '1';
  // date 契约（f）：未提供 → draftDate 空、DraftName 留空并记 notes；提供但不合 yyyy-mm-dd → fail-closed。
  const dateProvided = Boolean(input.date?.trim());
  const draftDate = dateProvided ? input.date!.trim() : '';
  if (dateProvided && !/^\d{4}-\d{2}-\d{2}$/.test(draftDate)) {
    throw new EdcBuildError('DRAFT_META_INVALID', `date 必须是 yyyy-mm-dd，收到「${draftDate}」`);
  }
  // G1：full 模式守卫在内核——参考库带任何逻辑/编码/Lab/Email 配置即拒绝（迁移未实现，不假装保留）。
  const counts = logicCounts(reference);
  if (!structural && input.logicMode === 'full' && counts.total > 0) {
    throw new EdcBuildError(
      'LOGIC_MIGRATION_NOT_IMPLEMENTED',
      `full 模式要求迁移参考库逻辑层，尚未实现：checks=${counts.checks}, derivations=${counts.derivations}, `
      + `customFunctions=${counts.customFunctions}, coder=${counts.coder}, lab=${counts.lab}, email=${counts.email}`,
    );
  }
  const notes: string[] = [];
  if (!structural) {
    if (!dateProvided) notes.push('K6: 未提供 date（yyyy-mm-dd），DraftName 留空，不造数');
    // G2：draft 模式参考库带逻辑层=有意不带，计数写入 notes，不静默。
    if (input.logicMode === 'draft' && counts.total > 0) {
      notes.push(`logic layer not carried (draft convention): checks=${counts.checks}, derivations=${counts.derivations}, customFunctions=${counts.customFunctions}`);
    }
  }
  let spec: BuildSpec = {
    project: input.project,
    draftName: '',
    logicMode: input.logicMode,
    edcFamily: input.edcFamily,
    forms: [],
    folders: [],
    matrices: [],
    dictionaries: reference ? reference.dictionaries.map((dictionary) => ({ ...dictionary, entries: dictionary.entries.map((entry) => ({ ...entry })) })) : [],
    draftMeta: emptyDraftMeta(draftVersion, draftDate),
  };
  const visitByForm = new Map<string, Set<string>>();
  for (const row of rows) {
    if (skip.has(row.row)) continue;
    const ruling = rulings.find((entry) => entry.row === row.row);
    // 无裁决默认：OID 在参考库 → kind='M' 整表迁移；不在 → kind='N' 新表单（一.4，网格经 visitFolderMap 落位）。
    let kind: RulingKind;
    if (ruling) kind = ruling.kind;
    else {
      const target = row.formOid || deriveOid(row);
      kind = reference && reference.forms.some((entry) => entry.oid === target) ? 'M' : 'N';
    }
    let form: FormSpec;
    if (kind === 'M') {
      const oid = ruling?.oid || row.formOid;
      if (!oid) throw new EdcBuildError('MATRIX_FORM_OID_MISSING', `行 ${row.row} 缺 FormOID，无法按 OID 迁移`);
      form = cloneForm(referenceForm(reference, oid), { name: row.formName || oid, active: true });
    } else if (kind === 'C' || kind === 'X') {
      // C/X 只能来自显式裁决（normalizeRulings 已保证带 src）；X 的语义是“同义而参考库无同名表”。
      if (!ruling) throw new EdcBuildError('RULING_ROW_INVALID', `行 ${row.row} 缺裁决`);
      const oid = ruling.oid || deriveOid(row);
      assertNewOid(oid, `行 ${row.row}（kind=${kind}）`);
      form = cloneForm(referenceForm(reference, ruling.src!), { oid, name: row.formName || oid, active: true });
    } else {
      const oid = ruling?.oid || row.formOid || deriveOid(row);
      assertNewOid(oid, `行 ${row.row}（kind=N）`);
      form = { oid, name: row.formName || oid, active: true, fields: [] };
    }
    spec.forms.push(form);
    for (const visit of row.visits) {
      const set = visitByForm.get(form.oid) ?? new Set<string>();
      set.add(visit);
      visitByForm.set(form.oid, set);
    }
    if (ruling && ruling.ops.length) {
      const applied = applyRulingOps(spec, form.oid, ruling);
      spec = applied.spec;
      form = applied.form;
    }
    // 迁移表单引用的码表内容随行带入（M/C/X）；N 行字段为空，码表只能经 add/replace_dict 注入。
    if (reference && form.fields.length) {
      const names = new Set(form.fields.map((field) => field.dictionary).filter((name): name is string => Boolean(name)));
      for (const name of names) {
        const dictionary = reference.dictionaries.find((entry) => entry.name === name);
        if (dictionary && !spec.dictionaries.some((entry) => entry.name === name)) {
          spec.dictionaries.push({ ...dictionary, entries: dictionary.entries.map((entry) => ({ ...entry })) });
        }
      }
    }
    // 追加的新字段受新建 OID 硬约束（迁移字段豁免：它们是既存事实）。
    const appended = ruling?.ops.filter((op) => op.op === 'append_field') ?? [];
    for (const op of appended) if (op.op === 'append_field') assertNewOid(op.field.oid, `行 ${row.row} append_field`);
  }
  spec.draftMeta.formVisitCounts = Object.fromEntries(
    spec.forms.map((form) => [form.oid, visitByForm.get(form.oid)?.size ?? 0]),
  );
  const trimValue = (value: string | undefined) => (value ?? '').trim();
  // 一.1/一.2（参考库权威）：Folders 与矩阵网格逐行逐列照搬参考库，禁止从访视列名造任何 OID。
  // 无参考库时（纯合成路径）才从访视名合成文件夹（folderOidOf，受 K7 幂等约束）。
  if (reference) {
    assertMatrixIdentity(reference.matrices);
    const referenceForms = new Set(reference.forms.map(form => form.oid));
    // 草稿只允许 K5 从有首夹的 ALL_CRF 重建 U_CRF。先判缺网格，再判访视映射。
    const canRebuildUnique = !structural && input.logicMode === 'draft' && input.edcFamily === 'rave'
      && (!input.conventionsOnly || input.conventionsOnly.includes('two-matrices'))
      && reference.matrices.some(m => isAllMatrix(m) && matrixGridPresent(m, referenceForms) && m.grid?.header[1]?.trim());
    for (const matrix of reference.matrices) {
      if (matrixGridPresent(matrix, referenceForms)) continue;
      if (!canRebuildUnique || matrix.oid.toUpperCase().replace(/[^A-Z0-9]/g, '') !== 'UCRF') {
        throw new EdcBuildError('MATRIX_GRID_MISMATCH', `参考库矩阵缺少网格：${matrix.oid}`);
      }
      notes.push(`K5: ${matrix.oid} 缺少网格，草稿按 ALL_CRF 首夹重建`);
    }
    spec.folders = reference.folders.map((folder) => ({ ...folder }));
    if (reference.folderRows?.length) spec.folderRows = reference.folderRows.map((row) => [...row]);
    const compiledForms = new Set(spec.forms.map((form) => form.oid));
    const grids: MatrixSpec[] = []; // 参考库网格逐份拷贝（一.2）
    for (const matrix of reference.matrices) {
      // 唯一获准重建的空网格交给 K5，不参与已有表单覆盖判定。
      if (!matrix.grid || !matrixGridPresent(matrix, referenceForms)) continue;
      const kept = matrix.grid.rows.filter((row) => compiledForms.has(trimValue(row[0])));
      if (kept.length < matrix.grid.rows.length) {
        notes.push(`Grid ${matrix.oid}: ${matrix.grid.rows.length - kept.length} rows removed (forms dropped or not in build)`);
      }
      grids.push({
        oid: matrix.oid, name: matrix.name,
        formOids: kept.map((row) => trimValue(row[0])),
        ...(matrix.placement ? { placement: matrix.placement } : {}),
        grid: { header: [...matrix.grid.header], rows: kept.map((row) => [...row]) },
      });
    }
    if (grids.length === 0) {
      grids.push({ oid: 'ALL_CRF', name: 'All_CRF', formOids: spec.forms.map((form) => form.oid) });
    }
    // 一.3：已在参考库网格里的表单，分配原样保留（Matrix 工作簿标记不重算）；
    // 一.4：新表单经 visitFolderMap 落位，无映射带标记 → VISIT_FOLDER_MAPPING_MISSING；无标记 → 不打 X 记 notes。
    const covered = new Set<string>();
    for (const grid of grids) for (const oid of grid.formOids) covered.add(oid);
    const allEntry = grids.find((grid) => isAllMatrix(grid)) ?? grids[0];
    const newWithoutMarks: string[] = [];
    const missingMappings = new Set<string>();
    let marksMismatch = 0;
    let unmappedVisits = 0;
    if (allEntry?.grid) {
      const header = allEntry.grid!.header;
      for (const form of spec.forms) {
        if (covered.has(form.oid)) {
          // 一.3 的一致性核对（仅在提供映射时才能把访视名翻成夹 OID）；未映射访视单独计数（⑦），不静默滤掉。
          if (input.visitFolderMap) {
            const rawVisits = [...(visitByForm.get(form.oid) ?? [])];
            const unmapped = rawVisits.filter((visit) => !input.visitFolderMap![visit]).length;
            unmappedVisits += unmapped;
            const visits = rawVisits.map((visit) => input.visitFolderMap![visit]).filter(Boolean);
            const refSet = allEntry.grid!.rows.find((row) => trimValue(row[0]) === form.oid)
              ? allEntry.grid!.header.slice(1).filter((_, offset) => allEntry.grid!.rows.some((row) => trimValue(row[0]) === form.oid && trimValue(row[offset + 1])))
              : [];
            const same = visits.length === refSet.length && visits.every((v) => refSet.includes(v));
            if (!same) marksMismatch += 1;
          }
          continue;
        }
        const visits = [...(visitByForm.get(form.oid) ?? [])];
        const row: string[] = [form.oid];
        if (visits.length) {
          for (const visit of visits) {
            const folderOid = input.visitFolderMap?.[visit];
            const columnIndex = folderOid ? header.findIndex((cell) => trimValue(cell) === folderOid) : -1;
            if (!folderOid || columnIndex < 0) missingMappings.add(visit);
            else row[columnIndex] = 'X';
          }
        } else {
          newWithoutMarks.push(form.oid);
        }
        allEntry.grid!.rows.push(row);
        allEntry.formOids.push(form.oid);
        // P-25：新表单同步落进所有已带网格的 U（Unique）视图——K5 对合规 U 网格 no-op，
        // 只写 ALL 会让新表单漏出 U_CRF；U 语义是每表单恰一个 X、落首夹列。
        for (const unique of grids) {
          if (unique === allEntry || !unique.grid) continue;
          if (unique.oid.toUpperCase().replace(/[^A-Z0-9]/g, '') !== 'UCRF') continue;
          const uniqueRow: string[] = [form.oid];
          if (unique.grid.header[1]?.trim()) uniqueRow[1] = 'X';
          unique.grid.rows.push(uniqueRow);
          unique.formOids.push(form.oid);
        }
      }
    }
    if (missingMappings.size > 0) {
      throw new EdcBuildError('VISIT_FOLDER_MAPPING_MISSING', `Matrix 访视标记没有 visitFolderMap 映射，无法落位（访视列名）: ${[...missingMappings].join(', ')}`);
    }
    if (newWithoutMarks.length > 0) {
      notes.push(`${newWithoutMarks.length} 个新表单无 Matrix 标记，未打 X: ${newWithoutMarks.slice(0, 20).join(', ')}${newWithoutMarks.length > 20 ? ', …' : ''}`);
    }
    if (marksMismatch > 0) notes.push(`Matrix 标记与参考库网格不同的表单数: ${marksMismatch}（以参考库为准）`);
    if (unmappedVisits > 0) notes.push(`unmapped visits: ${unmappedVisits}`);
    // 过滤掉未纳入本版的表单以后再判一次，避免生成只有表头的空壳矩阵。
    for (const grid of grids) {
      if (!grid.grid || matrixGridPresent(grid, compiledForms)) continue;
      if (canRebuildUnique && grid.oid.toUpperCase().replace(/[^A-Z0-9]/g, '') === 'UCRF') {
        notes.push(`K5: ${grid.oid} 缺少本版表单，草稿按 ALL_CRF 首夹重建`);
        continue;
      }
      throw new EdcBuildError('MATRIX_GRID_MISMATCH', `矩阵没有本版表单或有效夹列：${grid.oid}`);
    }
    spec.matrices = grids;
  } else {
    const takenFolders = new Set<string>();
    for (const row of rows) {
      for (const visit of row.visits) {
        const oid = folderOidOf(visit, takenFolders);
        takenFolders.add(oid);
        if (!spec.folders.some((folder) => folder.oid === oid)) {
          spec.folders.push({ oid, name: visit });
        }
      }
    }
    spec.matrices = [{ oid: 'ALL_CRF', name: 'All_CRF', formOids: spec.forms.map((form) => form.oid) }];
  }
  // G3：对账专用结构层编译到此为止——不含逻辑层、不应用规范、不写 DraftName。
  if (structural) return spec;
  // ①合并 notes：先保留循环内累积的（如 drop_fields 零匹配），再补本阶段 notes，两类都不丢。
  spec.notes = [...(spec.notes ?? []), ...notes];
  if (input.logicMode === 'full') {
    // full=纯克隆：不应用任何草稿阶段规范（K1–K5/K7），只按 K6 契约落 DraftName（不动控件与文案）。
    // 一.7：Folders 与矩阵网格已按参考库原样拷贝，full 模式不做任何改动。
    const name = draftNameOf(input.project, draftVersion, draftDate);
    if (name) spec.draftName = name;
    return spec;
  }
  return applyConventions(spec, input.edcFamily, input.conventionsOnly);
}
