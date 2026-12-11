// STG-10 存储权威登记表的校验规则（纯逻辑、无文件 IO；CLI 接线在 scripts/store-authority-check.mjs）。
//
// 登记表规则（输入 evidence/wp-02/store-authorities.json 已解析对象）：
//   R1 必填字段齐备；R2 control/knowledge 各恰一份 authority===true；R3 非权威库不可写且不兜底；
//   R4 同一类至多一份可写且必是权威；R5 authority/writable 留空逐份报未决（有未决则整体不通过）；
//   R6 控制与知识写者职责不同。
// 布局规则（--layout 的 { services, storeFiles }）：L1 每个服务按文件名指向该类「权威且可写」的库；
//   L2 storeFiles 不出现登记表没有的库文件。
// authority/writable 为 null 表示「由项目负责人决定，尚未决定」——规则如实报 PENDING；
// 通过判据统一是「全部 finding 均 PASS」，因此任何未决都会压低整体结论。
import { basename } from 'node:path';

const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;
/** authority/writable 留空（null/undefined）即「未决」。 */
const isUnset = (v) => v === null || v === undefined;
const idsOf = (list) => list.map((s) => s.id ?? '(无 id)').join(', ');
const finding = (rule, level, message) => ({ rule, level, message });

/**
 * R1：输入 stores 与合法 class 名集合，逐份核对 class/file/pathSource/writerProcess/lock/recovery；
 * 返回 finding 数组——每份缺字段的库一条 FAIL，全部齐备则一条 PASS。
 */
export function ruleRequiredFields(stores, classNames) {
  const bad = stores
    .map((s) => [s, requiredFieldIssues(s, classNames)])
    .filter(([, issues]) => issues.length > 0);
  if (bad.length === 0) {
    return [finding('R1', 'PASS', `全部 ${stores.length} 份库的 class/file/pathSource/writerProcess/lock/recovery 齐备`)];
  }
  return bad.map(([s, issues]) => finding('R1', 'FAIL', `库 ${s.id ?? '(无 id)'}：${issues.join('；')}`));
}

/** R1 的单份库检查：输入一份 store 与合法 class 名集合，返回缺失原因列表（空数组 = 齐备）。 */
function requiredFieldIssues(store, classNames) {
  const issues = [];
  if (!classNames.has(store.class)) {
    issues.push(`class 缺失或不在 classes 里（${JSON.stringify(store.class)}）`);
  }
  if (!isNonEmptyString(store.file)) issues.push('file 缺失或为空');
  if (!Array.isArray(store.pathSource) || store.pathSource.length === 0 || !store.pathSource.every(isNonEmptyString)) {
    issues.push('pathSource 缺失、为空或含空项');
  }
  if (!isNonEmptyString(store.writerProcess)) issues.push('writerProcess 缺失或为空');
  if (!isNonEmptyString(store.lock)) issues.push('lock 缺失或为空');
  if (!isNonEmptyString(store.recovery)) issues.push('recovery 缺失或为空');
  return issues;
}

/**
 * R2：输入 stores，核对 control 与 knowledge 两类各恰有一份 authority===true；
 * 返回 finding 数组——每类一条；类内有 authority 留空、无法判定时报 PENDING 而非 FAIL。
 */
export function ruleOneAuthorityPerClass(stores) {
  return ['control', 'knowledge'].flatMap((name) =>
    authorityFindingsForClass(stores.filter((s) => s.class === name), name),
  );
}

/** R2 的单类检查：恰一份权威 → PASS；≥2 份 → FAIL；有留空导致无法判定 → PENDING；确定没有 → FAIL。 */
function authorityFindingsForClass(inClass, name) {
  const trueOnes = inClass.filter((s) => s.authority === true);
  const unsetOnes = inClass.filter((s) => isUnset(s.authority));
  if (trueOnes.length === 1 && unsetOnes.length === 0) {
    return [finding('R2', 'PASS', `${name} 类恰有一个权威：${trueOnes[0].id}`)];
  }
  if (trueOnes.length >= 2) {
    return [finding('R2', 'FAIL', `${name} 类有 ${trueOnes.length} 份 authority===true（${idsOf(trueOnes)}），必须恰有一份`)];
  }
  if (trueOnes.length === 1) {
    return [finding('R2', 'PENDING', `${name} 类已有候选权威 ${trueOnes[0].id}，但 ${unsetOnes.length} 份 authority 未决（${idsOf(unsetOnes)}），无法确认恰有一个`)];
  }
  if (unsetOnes.length > 0) {
    return [finding('R2', 'PENDING', `${name} 类没有 authority===true 的库，${unsetOnes.length} 份 authority 未决（${idsOf(unsetOnes)}）`)];
  }
  return [finding('R2', 'FAIL', `${name} 类没有任何 authority===true 的库`)];
}

/**
 * R3：输入 stores，核对全部已决非权威库（authority===false）均 writable===false 且 failover===false；
 * 返回 finding 数组——每份违规库一条 FAIL；没有已决副本时一条 PASS 并注明未决项归 R5。
 */
export function ruleCopiesNotWritable(stores) {
  const decidedCopies = stores.filter((s) => s.authority === false);
  const bad = decidedCopies.filter((s) => s.writable !== false || s.failover !== false);
  if (bad.length === 0) {
    const message = decidedCopies.length === 0
      ? '没有 authority===false 的库（已决副本为零；未决项见 R5）'
      : `全部 ${decidedCopies.length} 份非权威库均 writable===false 且 failover===false`;
    return [finding('R3', 'PASS', message)];
  }
  return bad.map((s) =>
    finding('R3', 'FAIL', `非权威库 ${s.id} 必须 writable===false 且 failover===false，实际 writable=${JSON.stringify(s.writable)}、failover=${JSON.stringify(s.failover)}`),
  );
}

/**
 * R4：输入 stores 与合法 class 名集合，按类核对「writable===true 至多一份，且必须就是该类权威」；
 * 返回 finding 数组——每类一条；唯一可写库的 authority 留空、无法确认它就是权威时报 PENDING。
 */
export function ruleSingleWritable(stores, classNames) {
  return [...classNames].flatMap((name) =>
    writableFindingsForClass(stores.filter((s) => s.class === name), name),
  );
}

/** R4 的单类检查：零可写或唯一可写即权威 → PASS；≥2 份可写或可写库非权威 → FAIL；authority 未决 → PENDING。 */
function writableFindingsForClass(inClass, name) {
  const writableOnes = inClass.filter((s) => s.writable === true);
  if (writableOnes.length === 0) {
    return [finding('R4', 'PASS', `${name} 类没有 writable===true 的库`)];
  }
  if (writableOnes.length >= 2) {
    return [finding('R4', 'FAIL', `${name} 类有 ${writableOnes.length} 份 writable===true（${idsOf(writableOnes)}），只能有一份且必须是权威`)];
  }
  if (writableOnes[0].authority === true) {
    return [finding('R4', 'PASS', `${name} 类唯一可写库 ${writableOnes[0].id} 即该类权威`)];
  }
  if (isUnset(writableOnes[0].authority)) {
    return [finding('R4', 'PENDING', `${name} 类唯一可写库 ${writableOnes[0].id} 的 authority 未决，无法确认它就是权威`)];
  }
  return [finding('R4', 'FAIL', `${name} 类唯一可写库 ${writableOnes[0].id} 不是权威（authority===false）`)];
}

/**
 * R5：输入 stores，把 authority 或 writable 留空的库逐份列为未决（PENDING，消息含类与文件名）；
 * 返回 finding 数组——无留空时一条 PASS。只要存在未决，checkRegistry 整体不通过。
 */
export function ruleNoPending(stores) {
  const pending = stores.filter((s) => isUnset(s.authority) || isUnset(s.writable));
  if (pending.length === 0) {
    return [finding('R5', 'PASS', '没有 authority/writable 留空的库')];
  }
  return pending.map((s) => {
    const what = [isUnset(s.authority) ? 'authority' : null, isUnset(s.writable) ? 'writable' : null].filter(Boolean).join(' 与 ');
    return finding('R5', 'PENDING', `未决：库 ${s.id}（${s.class} 类，${s.file}）的 ${what} 留空，待项目负责人决定`);
  });
}

/**
 * R6：输入 classes，核对 control 与 knowledge 的 writerResponsibility 不同（不同写者职责）；
 * 返回单条 finding——缺类定义或职责相同 → FAIL，否则 PASS。
 */
export function ruleDistinctWriters(classes) {
  const controlClass = classes.find((c) => c?.class === 'control');
  const knowledgeClass = classes.find((c) => c?.class === 'knowledge');
  if (!controlClass || !knowledgeClass) {
    return [finding('R6', 'FAIL', 'classes 缺少 control 或 knowledge 定义，无法核对写者职责')];
  }
  const same = String(controlClass.writerResponsibility ?? '').trim() === String(knowledgeClass.writerResponsibility ?? '').trim();
  if (same) {
    return [finding('R6', 'FAIL', 'control 与 knowledge 的 writerResponsibility 相同，违背「控制与知识保有不同写者职责」')];
  }
  return [finding('R6', 'PASS', `control 与 knowledge 写者职责不同：『${controlClass.writerResponsibility}』 / 『${knowledgeClass.writerResponsibility}』`)];
}

/**
 * 校验登记表：输入已解析的 registry，依次调用 R1–R6 并汇总 findings；
 * 返回 { ok, findings }——ok 即「全部 finding 均 PASS」；stores/classes 缺数组时只回一条 FAIL。
 */
export function checkRegistry(registry) {
  if (!Array.isArray(registry?.stores) || !Array.isArray(registry?.classes)) {
    return { ok: false, findings: [finding('R1', 'FAIL', '登记表缺少 stores 或 classes 数组')] };
  }
  const stores = registry.stores;
  const classes = registry.classes;
  const classNames = new Set(classes.map((c) => c?.class));
  const findings = [
    ...ruleRequiredFields(stores, classNames),
    ...ruleOneAuthorityPerClass(stores),
    ...ruleCopiesNotWritable(stores),
    ...ruleSingleWritable(stores, classNames),
    ...ruleNoPending(stores),
    ...ruleDistinctWriters(classes),
  ];
  return { ok: findings.every((f) => f.level === 'PASS'), findings };
}

/**
 * L1：输入 stores 与布局 services，按文件名（basename）逐个服务核对其库已登记且是「权威且可写」；
 * 返回 finding 数组——每个服务一条；文件名匹配不到登记库或无权威可写匹配 → FAIL。
 */
export function ruleServiceStoreBindings(stores, services) {
  return services.map((svc) => serviceBindingFinding(stores, svc));
}

/** L1 的单服务检查：输入 stores 与一个服务（{name, storePath}），返回该服务一条 finding。 */
function serviceBindingFinding(stores, svc) {
  const file = basename(String(svc?.storePath ?? ''));
  const name = svc?.name ?? '(无名)';
  const candidates = stores.filter((s) => s.file === file);
  if (candidates.length === 0) {
    return finding('L1', 'FAIL', `服务 ${name} 指向 ${file || '(空路径)'}：登记表中没有这份库（未登记的库文件）`);
  }
  const authoritative = candidates.filter((s) => s.authority === true && s.writable === true);
  if (authoritative.length > 0) {
    return finding('L1', 'PASS', `服务 ${name} 指向 ${file} → 权威且可写：${idsOf(authoritative)}`);
  }
  const state = candidates
    .map((s) => `${s.id}(authority=${JSON.stringify(s.authority)},writable=${JSON.stringify(s.writable)})`)
    .join(', ');
  return finding('L1', 'FAIL', `服务 ${name} 指向 ${file}，匹配到 ${state}；没有任何一份同时 authority===true 且 writable===true`);
}

/**
 * L2：输入 stores 与布局 storeFiles，找出登记表里没有的库文件；
 * 返回 finding 数组——每个未登记文件一条 FAIL（原因固定「未登记的库文件」），全部已登记则一条 PASS。
 */
export function ruleNoUnregisteredStoreFiles(stores, storeFiles) {
  const unregistered = storeFiles.filter((entry) => !stores.some((s) => s.file === basename(String(entry))));
  if (unregistered.length === 0) {
    return [finding('L2', 'PASS', `storeFiles 里 ${storeFiles.length} 个文件都已登记`)];
  }
  return unregistered.map((entry) => finding('L2', 'FAIL', `未登记的库文件：${entry}`));
}

/**
 * 校验现状布局：输入 registry 与已解析的 layout，调用 L1/L2 两个子规则并汇总；
 * 返回 { ok, findings }，ok 判据同 checkRegistry；services/storeFiles 缺数组时只回一条 FAIL。
 */
export function checkLayout(registry, layout) {
  if (!Array.isArray(layout?.services) || !Array.isArray(layout?.storeFiles)) {
    return { ok: false, findings: [finding('L1', 'FAIL', '布局缺少 services 或 storeFiles 数组')] };
  }
  const stores = Array.isArray(registry?.stores) ? registry.stores : [];
  const findings = [
    ...ruleServiceStoreBindings(stores, layout.services),
    ...ruleNoUnregisteredStoreFiles(stores, layout.storeFiles),
  ];
  return { ok: findings.every((f) => f.level === 'PASS'), findings };
}
