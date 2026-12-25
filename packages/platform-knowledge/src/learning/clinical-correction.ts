/** 规则元数据的受控投影。岗位是来源 Run 的处理视角，不表示人工签批权限。
 * 禁止复制病历值和修改备注。项目、租户与权限由调用方在受管上下文中隔离。 */
const dimensions = ['roleId', 'scenario', 'edc', 'baseline', 'visit', 'form', 'field', 'condition'] as const;
const reasons = ['PROTOCOL', 'METADATA', 'MEDICAL_REVIEW', 'QC', 'EXCEPTION'] as const;
const keys = [...dimensions, 'before', 'after', 'reasonCode'] as const;
const keysWithRoleVersion = [...keys, 'roleVersion'] as const;
export type ClinicalScope = Readonly<Record<typeof dimensions[number], string>>;
export type ClinicalCorrection = ClinicalScope & {
  readonly before: string;
  readonly after: string;
  readonly reasonCode: typeof reasons[number];
  /** 纠正时的岗位/方案版本（可选）：随个案与提案台账落列可查；缺省 = 未声明。 */
  readonly roleVersion?: string;
};

interface Profile {
  pluginId: string;
  rolesByScenario: Record<string, string[]>;
  roleChecks: Record<string, string>;
  actions: Record<string, string>;
}

// 首批五场景按控制面的 SCENARIOS_V1.allowedRoles 限定；另两场景暂按插件清单限定。
// 仅提供复核话术。任何临床处理、配置变更或知识发布都要沿用原有验证与授权。
const profiles: Profile[] = [
  {
    pluginId: 'dm-dvp',
    rolesByScenario: {
      'dvp.produce': ['clinical.dm-programmer', 'clinical.dm', 'clinical.dm-lead', 'clinical.dbd',
        'clinical.stats', 'clinical.medical', 'clinical.qc'],
      'dvp.revise': ['clinical.dm', 'clinical.dbd', 'clinical.stats', 'clinical.qc'],
    },
    roleChecks: {
      'clinical.dm-programmer': '边界值、空值与前提未知时，程序输出能否逐条追溯到规则分支？',
      'clinical.dm': '方案例外、非计划访视与提前终止时，是否仍应提出质疑？',
      'clinical.dm-lead': '跨访视规则有无冲突，例外由谁裁决并记录适用版本？',
      'clinical.dbd': '重复表单实例、字段可见性与触发条件能否准确定位同一条记录？',
      'clinical.stats': '缺失判定会不会改变分析集归属或终点衍生所需数据？',
      'clinical.medical': '临床例外是否有医学依据，哪些分歧应升级给医学负责人？',
      'clinical.qc': '能否依据方案独立重算正例、反例和边界例，并核对漏报与误报？',
    },
    actions: {
      OPTIONAL: '按当前方案复核该访视的选填依据，避免仅因空值提出质疑。',
      REQUIRED: '复核该访视的必填依据，检查缺失值及方案规定的豁免条件。',
      CONDITIONAL: '按生效条件分别回放适用、不适用及前提未知的缺失值核查。',
    },
  },
  {
    pluginId: 'dm-listing',
    rolesByScenario: {
      'listing.produce': ['clinical.dm', 'clinical.dbd', 'clinical.medical', 'clinical.stats', 'clinical.qc'],
      'listing.rerun-batch': ['clinical.dm', 'clinical.dbd', 'clinical.medical', 'clinical.stats'],
    },
    roleChecks: {
      'clinical.dm': '源数据与派生列的差异能否追溯到同一数据截止点和原记录？',
      'clinical.dbd': '关联键能否区分重复事件和多次访视，连接后是否增行或丢行？',
      'clinical.medical': '术语版本、纳入例外和不一致标记是否需要升级至医学裁决？',
      'clinical.stats': '统计单位是事件还是受试者，重复事件按哪一版规则计数？',
      'clinical.qc': '能否从冻结输入独立重算标记，并核对漏列、重复与不一致项？',
    },
    actions: {
      SOURCE_ONLY: '仅展示来源标记，核对原值和来源版本。',
      DUAL_FLAG: '分列来源标记与派生标记，核对批准术语表版本和匹配依据。',
      REVIEW_DISCORDANCE: '保留来源标记，将不一致记录交医学审核，待裁决后再更新派生逻辑。',
    },
  },
  {
    pluginId: 'ec-clinical-dm-participants',
    rolesByScenario: { 'participants.produce': ['clinical.pm', 'clinical.dm', 'clinical.stats', 'clinical.qc'] },
    roleChecks: {
      'clinical.pm': '缺失访视和时间冲突是否影响交付节点，由谁跟踪至关闭？',
      'clinical.dm': '非计划访视、部分日期及重复记录能否回溯到各自的原始实例？',
      'clinical.stats': '部分日期或同日事件是否会改变分析窗归属，排序依据是否明确？',
      'clinical.qc': '能否独立重建时间线，核对同日、缺时和逆序事件？',
    },
    actions: {
      VISIT_ORDER: '按方案访视顺序复核受试者概况，明确非计划访视的展示位置。',
      EVENT_ORDER: '按实际事件时间核对顺序，保留原始访视标识并单列未知时间。',
      REVIEW_TIMELINE: '时间与访视顺序冲突时保留两项证据，交人工复核。',
    },
  },
  {
    pluginId: 'ec-clinical-dm-viz',
    rolesByScenario: { 'viz.denominator': ['clinical.dm', 'clinical.stats'] },
    roleChecks: {
      'clinical.dm': '中心转移、重复访视和缺失标识是否造成重复或遗漏？',
      'clinical.stats': '分析集、分母单位和汇总层次是否与批准的统计口径一致？',
    },
    actions: {
      OBSERVATIONS: '按观察记录核对分母，标明单位和分析时间窗。',
      UNIQUE_SUBJECTS: '按授权分析人群和受试者唯一键去重，复核重复访视与跨中心计数。',
      UNIQUE_VISITS: '按受试者及访视实例复合键复核分母，保留真实重复访视。',
    },
  },
  {
    pluginId: 'edc-build',
    rolesByScenario: { 'build.field': ['clinical.edc-builder'] },
    roleChecks: {
      'clinical.edc-builder': '重复实例、条件反转和版本迁移后，既有值与录入限制能否保留？',
    },
    actions: {
      ALWAYS_VISIBLE: '复核字段应始终显示的依据，检查重复表单和历史记录。',
      CONDITIONAL_DISPLAY: '仅拟定条件显示配置，回放触发、未触发与撤销触发时的历史值处理。',
      READ_ONLY: '核对只读字段的来源与写入责任，确认人工录入和导入路径符合设计。',
    },
  },
];

function invalid(): never {
  throw new Error('CLINICAL_CORRECTION_INVALID');
}

function closed(value: unknown, expected: readonly string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).length !== expected.length) invalid();
  for (const key of expected) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) invalid();
  }
}

function controlledId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value)
    || /^(any|all|null|undefined|unknown|wildcard)$/i.test(value)) invalid();
}

function scopeProfile(scope: ClinicalScope, pluginId?: string): Profile {
  controlledId(scope.scenario);
  const profile = profiles.find((p) => Object.hasOwn(p.rolesByScenario, scope.scenario));
  if (!profile || (pluginId !== undefined && pluginId !== profile.pluginId)
    || !profile.rolesByScenario[scope.scenario].includes(scope.roleId)) invalid();
  for (const key of dimensions) {
    controlledId(scope[key]);
    const aggregate = profile.pluginId === 'ec-clinical-dm-viz' && (key === 'visit' || key === 'form');
    if (aggregate ? scope[key] !== 'NA' : /^na$/i.test(scope[key])) invalid();
  }
  return profile;
}

function action(profile: Profile, value: unknown): string {
  if (typeof value !== 'string' || !Object.hasOwn(profile.actions, value)) invalid();
  return profile.actions[value];
}

export function parseClinicalCorrection(value: unknown, pluginId?: string): ClinicalCorrection {
  // roleVersion 是后增可选键：带与不带都接受，其余键仍封闭（旧形状行为不变）。
  try { closed(value, keys); } catch { closed(value, keysWithRoleVersion); }
  const validated = value as ClinicalCorrection;
  if (validated.roleVersion !== undefined) controlledId(validated.roleVersion);
  const profile = scopeProfile(validated, pluginId);
  if (!reasons.includes(validated.reasonCode) || validated.before === validated.after) invalid();
  action(profile, validated.before);
  action(profile, validated.after);
  return Object.freeze({ ...validated });
}

/** 原动作文本可绑定已审方法摘要，岗位复核问题单独投影，不改写方法或签批权限。 */
export function clinicalAdvice(value: ClinicalCorrection, part: 'action' | 'roleCheck' = 'action'): string {
  const parsed = parseClinicalCorrection(value);
  const profile = scopeProfile(parsed);
  if (part === 'action') return action(profile, parsed.after);
  if (part !== 'roleCheck' || !Object.hasOwn(profile.roleChecks, parsed.roleId)) invalid();
  return profile.roleChecks[parsed.roleId];
}

export interface ClinicalRow {
  key: string;
  scope: ClinicalScope;
  action: string;
}

export type ClinicalDelta =
  | { key: string; state: 'HOLD'; reason: 'ADDED' | 'REMOVED' | 'AMBIGUOUS_SCOPE' }
  | { key: string; state: 'HOLD'; reason: 'REMAPPED'; changed: (keyof ClinicalScope)[] }
  | { key: string; state: 'REVIEW'; clinical: ClinicalCorrection };

/** 只对同一受控项目的两个投影做比较。稳定行键由生产插件提供，不靠列序或字段标题猜测。
 * 变更位置、缺侧或同范围多行必须人工澄清。每个 REVIEW 仍需绑定本次具名纠正与证据。 */
export function compareClinicalRows(
  beforeRows: readonly ClinicalRow[],
  afterRows: readonly ClinicalRow[],
  pluginId: string,
  reasonCode: ClinicalCorrection['reasonCode'],
): ClinicalDelta[] {
  if (!Array.isArray(beforeRows) || !Array.isArray(afterRows) || (!beforeRows.length && !afterRows.length)
    || !reasons.includes(reasonCode) || typeof pluginId !== 'string') invalid();
  const byScope = new Map<string, Set<string>>();
  const scopeKey = (s: ClinicalScope) => JSON.stringify(dimensions.map((k) => s[k]));
  function index(rows: readonly ClinicalRow[]) {
    const entries = new Map<string, ClinicalRow>();
    for (const row of rows) {
      closed(row, ['key', 'scope', 'action']);
      controlledId(row.key);
      if (entries.has(row.key)) invalid();
      closed(row.scope, dimensions);
      action(scopeProfile(row.scope, pluginId), row.action);
      entries.set(row.key, row);
      const k = scopeKey(row.scope);
      if (!byScope.has(k)) byScope.set(k, new Set());
      byScope.get(k)!.add(row.key);
    }
    return entries;
  }
  const before = index(beforeRows);
  const after = index(afterRows);
  const deltas: ClinicalDelta[] = [];
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const a = before.get(key);
    const b = after.get(key);
    if (!a || !b) {
      deltas.push({ key, state: 'HOLD', reason: a ? 'REMOVED' : 'ADDED' });
      continue;
    }
    const changed = dimensions.filter((k) => a.scope[k] !== b.scope[k]);
    if (changed.length) {
      deltas.push({ key, state: 'HOLD', reason: 'REMAPPED', changed });
    } else if (byScope.get(scopeKey(a.scope))!.size > 1) {
      deltas.push({ key, state: 'HOLD', reason: 'AMBIGUOUS_SCOPE' });
    } else if (a.action !== b.action) {
      const clinical = parseClinicalCorrection({ ...b.scope, before: a.action, after: b.action, reasonCode }, pluginId);
      deltas.push({ key, state: 'REVIEW', clinical });
    }
  }
  return deltas;
}
