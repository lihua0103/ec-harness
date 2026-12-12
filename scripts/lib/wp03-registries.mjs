// WP-03 登记纯校验：只判断传入的数据形状与一致性，不做任何 IO，也不执行样例命令。

// 不变量拒绝样例必须覆盖的需求：需求说明书中列有「违反」条件的 PLT-03 至 PLT-10。
export const REQUIRED_INVARIANT_IDS = ['PLT-03', 'PLT-04', 'PLT-05', 'PLT-06', 'PLT-07', 'PLT-08', 'PLT-09', 'PLT-10'];

// 决策开关必须登记的七条提案：架构设计「需进入变更流程的条款」表中的 P-K 至 P-G。
export const REQUIRED_SWITCH_IDS = ['P-K', 'P-B', 'P-O', 'P-T', 'P-X', 'P-R', 'P-G'];

const SAMPLE_KINDS = new Set(['test', 'gate', 'not-run']);
// 开关已进入代码强制阶段：enforcementNote 必须以「已强制」开头并写明代码位置（文件:行号）；
// 仍写「本批只登记，未在代码中强制」的按缺登记处理。
const ENFORCEMENT_NOTE_PREFIX = '已强制';
const ENFORCEMENT_NOTE_REFERENCE = /[\w./@-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md):\d+(?:-\d+)?/;

function isBlankText(value) {
  return typeof value !== 'string' || value.trim() === '';
}

function sampleProblems(sample, where, seenSamples) {
  const problems = [];
  if (!sample || typeof sample !== 'object') {
    problems.push(`${where} 不是对象`);
    return problems;
  }
  if (isBlankText(sample.sampleId)) problems.push(`${where} 缺 sampleId`);
  else if (seenSamples.has(sample.sampleId)) problems.push(`${where} sampleId 重复：${sample.sampleId}`);
  if (!isBlankText(sample.sampleId)) seenSamples.add(sample.sampleId);
  if (!SAMPLE_KINDS.has(sample.kind)) problems.push(`${where} kind 必须是 test、gate 或 not-run：${String(sample.kind)}`);
  if (isBlankText(sample.title)) problems.push(`${where} 缺 title`);
  if (isBlankText(sample.rejection)) problems.push(`${where} 缺拒绝信号 rejection`);
  if (sample.kind === 'not-run') {
    if (isBlankText(sample.batch)) problems.push(`${where} not-run 样例缺 batch`);
    if (isBlankText(sample.owner)) problems.push(`${where} not-run 样例缺 owner`);
    return problems;
  }
  if (isBlankText(sample.command)) problems.push(`${where} 可执行样例缺 command`);
  if (isBlankText(sample.package)) problems.push(`${where} 可执行样例缺 package`);
  if (isBlankText(sample.expectOutput)) problems.push(`${where} 可执行样例缺期望输出 expectOutput`);
  return problems;
}

function invariantProblems(entry, index, knownSlots, registered) {
  const problems = [];
  if (!entry || typeof entry !== 'object') {
    problems.push(`invariants[${index}] 不是对象`);
    return problems;
  }
  const { id, violation, verifiedInBatch, samples } = entry;
  if (isBlankText(id)) {
    problems.push(`invariants[${index}] 缺 id`);
    return problems;
  }
  if (registered.has(id)) problems.push(`${id} 重复登记`);
  registered.add(id);
  if (!knownSlots.has(id)) problems.push(`${id} 不在需求台账 slots 中`);
  if (isBlankText(violation)) problems.push(`${id} 缺 violation 违反原文`);
  if (isBlankText(verifiedInBatch)) problems.push(`${id} 缺 verifiedInBatch`);
  if (!Array.isArray(samples) || samples.length === 0) {
    problems.push(`${id} 缺 samples 反例清单`);
    return problems;
  }
  const seenSamples = new Set();
  samples.forEach((sample, sampleIndex) => {
    problems.push(...sampleProblems(sample, `${id}.samples[${sampleIndex}]`, seenSamples));
  });
  return problems;
}

// 契约：validateInvariantSamples(data, { slotIds }) 返回问题字符串数组；data 为每条 PLT 一个对象的数组，slotIds 为需求台账全部 slot id；返回空数组即登记有效。
export function validateInvariantSamples(data, { slotIds }) {
  if (!Array.isArray(data)) return ['不变量样例登记必须是不变量对象数组'];
  const problems = [];
  const knownSlots = new Set(slotIds);
  const registered = new Set();
  for (const id of REQUIRED_INVARIANT_IDS) {
    if (!data.some((entry) => entry && entry.id === id)) problems.push(`缺少不变量 ${id} 的拒绝样例登记`);
  }
  data.forEach((entry, index) => {
    problems.push(...invariantProblems(entry, index, knownSlots, registered));
  });
  return problems;
}

function workPackageNumber(id) {
  const match = typeof id === 'string' ? /^WP-(\d+)$/.exec(id) : null;
  return match === null ? null : Number(match[1]);
}

function switchProblems(entry, index, knownWorkPackages, registered, slotWpById) {
  const problems = [];
  if (!entry || typeof entry !== 'object') {
    problems.push(`switches[${index}] 不是对象`);
    return problems;
  }
  const { id, title, decision, activation, ownerRoles, relatedRequirements, otherSourceIds, latestDecisionPoint } = entry;
  if (isBlankText(id)) {
    problems.push(`switches[${index}] 缺 id`);
    return problems;
  }
  if (registered.has(id)) problems.push(`${id} 重复登记`);
  registered.add(id);
  if (isBlankText(title)) problems.push(`${id} 缺 title`);
  if (!('adr' in entry)) problems.push(`${id} 缺 adr 字段（无 ADR 的提案写 null）`);
  if (isBlankText(decision)) problems.push(`${id} 缺 decision 决定原文`);
  if (isBlankText(activation)) problems.push(`${id} 缺 activation 生效原文`);
  if (!Array.isArray(ownerRoles) || ownerRoles.length === 0 || ownerRoles.some((role) => isBlankText(role))) {
    problems.push(`${id} 缺负责人 ownerRoles`);
  }
  if (isBlankText(latestDecisionPoint) || !knownWorkPackages.has(latestDecisionPoint)) {
    problems.push(`${id} 最晚决定点 ${String(latestDecisionPoint)} 不是台账工作包`);
  }
  if (!Array.isArray(otherSourceIds)) problems.push(`${id} 缺 otherSourceIds`);
  if (!Array.isArray(relatedRequirements)) {
    problems.push(`${id} 缺 relatedRequirements`);
  } else if (slotWpById) {
    // 相关需求必须逐条能在需求台账 slots 里对上，出现台账没有的编号直接算问题，不许悄悄忽略；
    // otherSourceIds 是来源文档里的非需求编号，不做台账校验。
    const unknown = relatedRequirements.filter((requirement) => !(typeof requirement === 'string' && slotWpById[requirement] !== undefined));
    for (const requirement of unknown) problems.push(`${id} 相关需求 ${String(requirement)} 不在需求台账 slots 中`);
    // 能对上工作包的相关需求取编号最小者作为最晚决定点。
    const resolved = relatedRequirements
      .map((requirement) => (typeof requirement === 'string' ? slotWpById[requirement] : null))
      .map(workPackageNumber)
      .filter((number) => number !== null);
    if (resolved.length > 0 && typeof latestDecisionPoint === 'string') {
      const smallest = `WP-${String(Math.min(...resolved)).padStart(2, '0')}`;
      if (latestDecisionPoint !== smallest) problems.push(`${id} 最晚决定点应为相关需求的最小工作包 ${smallest}，实际 ${latestDecisionPoint}`);
    }
  }
  if (!entry.switch || typeof entry.switch !== 'object') {
    problems.push(`${id} 缺 switch 开关对象`);
    return problems;
  }
  const { name, enforcedBy, enforcementNote } = entry.switch;
  if (isBlankText(name)) problems.push(`${id} 缺 switch.name`);
  if (entry.switch.default !== 'off') problems.push(`${id} 开关默认必须是 off：${String(entry.switch.default)}`);
  if (enforcedBy !== null) problems.push(`${id} enforcedBy 现阶段必须为 null：${String(enforcedBy)}`);
  if (
    isBlankText(enforcementNote)
    || !enforcementNote.startsWith(ENFORCEMENT_NOTE_PREFIX)
    || !ENFORCEMENT_NOTE_REFERENCE.test(enforcementNote)
  ) {
    problems.push(`${id} 缺 enforcementNote：须以「${ENFORCEMENT_NOTE_PREFIX}」开头并写明代码位置（文件:行号）`);
  }
  return problems;
}

// 契约：validateDecisionSwitches(data, { workPackageIds, slotWpById }) 返回问题字符串数组；workPackageIds 为台账全部工作包 id，slotWpById（slot id → wp id）可选，提供时校验 relatedRequirements 逐条在台账 slots 中且最晚决定点等于相关需求的最小工作包（otherSourceIds 不做台账校验）；返回空数组即登记有效。
export function validateDecisionSwitches(data, { workPackageIds, slotWpById = null }) {
  if (!Array.isArray(data)) return ['决策开关登记必须是开关对象数组'];
  const problems = [];
  const knownWorkPackages = new Set(workPackageIds);
  const registered = new Set();
  for (const id of REQUIRED_SWITCH_IDS) {
    if (!data.some((entry) => entry && entry.id === id)) problems.push(`缺少决策开关 ${id}`);
  }
  data.forEach((entry, index) => {
    problems.push(...switchProblems(entry, index, knownWorkPackages, registered, slotWpById));
  });
  return problems;
}

// 契约：judgeSampleRun({ exitCode, outputText, expectOutput }) 返回 { matched, status }；退出码为 0 且输出包含期望片段时 status 为 'PASS'，否则 'FAIL'。
export function judgeSampleRun({ exitCode, outputText, expectOutput }) {
  const matched = typeof outputText === 'string' && !isBlankText(expectOutput) && outputText.includes(expectOutput);
  const status = exitCode === 0 && matched ? 'PASS' : 'FAIL';
  return { matched, status };
}
