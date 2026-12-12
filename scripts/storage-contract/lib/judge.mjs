/** 判定：把适配器回执与合同清单、参考结果、GAP 登记对照，得出每条合同的最终状态。
 *  规则（需求 STG-02）：id 不在清单 → FAIL；缺结果 → FAIL；ERROR → FAIL；
 *  参考 PASS 而现在非 PASS → FAIL；GAP 未登记 → FAIL；参考 GAP 现在 PASS → PASS 并提示更新参考。 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 读取某适配器的参考结果（id → PASS|GAP 映射）；文件缺失或格式不符返回 null。
 */
export function readReference(referenceDir, name) {
  const file = join(referenceDir, `${name}.json`);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed?.results && typeof parsed.results === 'object' ? parsed.results : null;
  } catch (error) {
    console.error(`storage-contract: 参考结果 ${file} 读取失败：${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * 判定一个适配器的全部合同。
 * 输入 { domain, contractList, adapterRows, executed, crashNote, reference, registeredGapIds }。
 * 返回 { rows: 终态行(PASS/GAP/NOT_RUN/FAIL，含 note), hints: 打印给用户的提示（去重） }。
 */
export function judgeAdapter({ domain, contractList, adapterRows, executed, crashNote, reference, registeredGapIds }) {
  const hints = [];
  // 合同清单缺失：结果原样透传；但已有参考结果的适配器不能静默退回 NOT_RUN，必须显式失败。
  if (!contractList) return { rows: notRunGuard(adapterRows, reference), hints };
  if (!executed && adapterRows.length === 0) {
    return {
      rows: contractList.map((contract) => failRow(contract, '缺少结果', null, `适配器未返回结果：${crashNote ?? '原因不明'}`)),
      hints,
    };
  }
  if (!executed) {
    if (reference !== null) return { rows: notRunGuard(adapterRows, reference), hints };
    hints.push('尚未建立参考结果');
    return { rows: adapterRows, hints };
  }
  if (reference === null) hints.push('尚未建立参考结果');
  const byId = new Map(adapterRows.map((row) => [row.id, row]));
  const rows = [];
  for (const contract of contractList) {
    const raw = byId.get(contract.id);
    if (!raw) {
      rows.push(failRow(contract, '缺少结果', null, '适配器未返回该合同'));
      continue;
    }
    rows.push(judgeOne({ domain, contract, raw, reference, registeredGapIds, hints }));
  }
  // 合成行不参与清单外 id 检查；真实回执里的未知 id 记 FAIL，避免静默吞掉。
  const knownIds = new Set(contractList.map((contract) => contract.id));
  for (const raw of adapterRows) {
    if (!raw.synthetic && !knownIds.has(raw.id)) {
      rows.push({
        id: raw.id, category: raw.category ?? '未知', requirement: raw.requirement ?? '—',
        target: raw.target ?? '—', status: 'FAIL', observed: String(raw.observed ?? ''),
        evidence: String(raw.evidence ?? ''), note: '结果 id 不在合同清单',
      });
    }
  }
  return { rows, hints: [...new Set(hints)] };
}

/** 合成 NOT_RUN 行在已有参考结果时一律判 FAIL：已冻结过实测结论的适配器不能静默退出合同集。 */
function notRunGuard(adapterRows, reference) {
  if (reference === null) return adapterRows;
  return adapterRows.map((row) => ({
    id: row.id,
    category: row.category ?? '未知',
    requirement: row.requirement ?? '—',
    target: row.target ?? '—',
    status: 'FAIL',
    observed: String(row.observed ?? ''),
    evidence: String(row.evidence ?? ''),
    note: '已建立参考结果的适配器不能退回 NOT_RUN',
  }));
}

/** 单条判定；终态只有 PASS/GAP：ERROR 与其它一切状态（NOT_RUN/拼错/缺字段）一律 FAIL。 */
function judgeOne({ domain, contract, raw, reference, registeredGapIds, hints }) {
  if (raw.status === 'ERROR') return failRow(contract, `适配器探针 ERROR：${String(raw.observed ?? '').slice(0, 120)}`, raw);
  if (raw.status !== 'PASS' && raw.status !== 'GAP') return failRow(contract, `非法状态 ${String(raw.status)}`, raw);
  const status = raw.status;
  if (reference?.[contract.id] === 'PASS' && status !== 'PASS') {
    return failRow(contract, `参考为 PASS，现为 ${status}`, raw);
  }
  let note;
  if (reference?.[contract.id] === 'GAP' && status === 'PASS') {
    note = '参考结果需更新（参考为 GAP，现为 PASS）';
    hints.push('参考结果需更新');
  }
  if (status === 'GAP' && !registeredGapIds.has(contract.id)) {
    // 保留探针原始 observed/evidence，GAP 归因靠原文；登记缺口写在 detail，不覆盖回执。
    return { ...failRow(contract, 'GAP 未登记', raw), detail: `未登记到 gaps/${domain}.json` };
  }
  return {
    id: contract.id,
    category: contract.category,
    requirement: contract.requirement,
    target: contract.target,
    status,
    observed: String(raw.observed ?? ''),
    evidence: String(raw.evidence ?? ''),
    ...(note ? { note } : {}),
  };
}

/** FAIL 行保留合同元数据，note 写明失败原因；有探针回执时原样保留 observed/evidence（GAP 归因靠原文，不置空）。 */
function failRow(contract, note, raw = null, fallbackObserved = '') {
  const hasRaw = raw !== null && typeof raw === 'object';
  return {
    id: contract.id,
    category: contract.category,
    requirement: contract.requirement,
    target: contract.target,
    status: 'FAIL',
    observed: hasRaw ? String(raw.observed ?? '') : fallbackObserved,
    evidence: hasRaw ? String(raw.evidence ?? '') : '',
    note,
  };
}
