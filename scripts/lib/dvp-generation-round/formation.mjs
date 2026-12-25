/** 队形视图的纯数据整理：提取 lead 步 runId（缺失返回 null，不再回退占位 'scoring'）与各步状态/lastReason；
 *  以及交付件 sha256 与 lead run 回执/控制面封存产物摘要的强校验。
 *  EL-02：skipped 不得被当作 sha 匹配通过，所有非 match 结果带 blocking:true 供正式链拒绝。 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { DEFAULT_CONTROL } from './args.mjs';
import { buildOperatorHeaders } from '../dvp-learning-round/client.mjs';

export function formationStepsSummary(view) {
  const steps = Array.isArray(view?.steps) ? view.steps : [];
  return steps.map((step) => ({
    stepId: step?.stepId ?? null,
    roleId: step?.roleId ?? null,
    state: step?.state ?? null,
    runId: step?.runId ?? null,
    lastReason: step?.lastReason ?? null,
  }));
}

/** 评分用 runId：优先 lead 步（stepId='lead'，其次主笔角色）的 runId；没有则返回 null。
 *  EL-02 修正：不再返回占位字符串 'scoring'，由调用方显式拒绝（不得把占位当正式输入）。 */
export function findLeadRunId(view) {
  const steps = Array.isArray(view?.steps) ? view.steps : [];
  const lead = steps.find((step) => step?.stepId === 'lead')
    ?? steps.find((step) => step?.roleId === 'clinical.dm-programmer');
  const runId = typeof lead?.runId === 'string' ? lead.runId.trim() : '';
  if (!runId || runId === 'scoring') return null;
  return runId;
}

function isSha256(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
}

/** 计算文件实际 sha256；缺失或不可读返回 null。 */
export function sha256File(path) {
  try {
    if (!statSync(path).isFile()) return null;
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
}

export function leadPlatformResultPath(workspaceDir, leadRunId) {
  if (!leadRunId || leadRunId === 'scoring') return null;
  return join(workspaceDir, '.platform', 'runs', leadRunId, 'platform-result.json');
}

/** 统一 skipped 结果：checked:false 且 blocking:true（EL-02：skipped 不得当作已核对通过）。 */
function skippedVerdict(reason, leadRunId, actualSha = null) {
  return { checked: false, status: 'skipped', blocking: true, reason, leadRunId, leadSha: null, actualSha, message: null };
}

/** 从 lead run 的 platform-result 中提取工作簿 sha256：只读结构化字段（工作簿回执键 / artifacts[].sha256）。
 *  不再从 summary 自由文本解析：真实回执叙述里的 sha 是模板母本摘要，曾致 R10 误报。 */
export function extractLeadWorkbookSha(result, generatedPath) {
  if (!result || typeof result !== 'object') return null;
  for (const key of ['workbookSha256', 'generatedSha256', 'sha256']) {
    if (isSha256(result[key])) return result[key].toLowerCase();
  }
  for (const nested of [result.workbook, result.receipt, result.generated]) {
    if (nested && typeof nested === 'object') {
      for (const key of ['workbookSha256', 'generatedSha256', 'sha256']) {
        if (isSha256(nested[key])) return nested[key].toLowerCase();
      }
    }
  }
  if (Array.isArray(result.artifacts)) {
    const base = typeof generatedPath === 'string' ? basename(generatedPath).toLowerCase() : '';
    for (const artifact of result.artifacts) {
      if (!artifact || !isSha256(artifact.sha256)) continue;
      const name = typeof artifact.name === 'string' ? artifact.name : '';
      const path = typeof artifact.path === 'string' ? artifact.path : '';
      if (base && (name.toLowerCase() === base || path.toLowerCase().endsWith(base))) return artifact.sha256.toLowerCase();
    }
    const xlsx = result.artifacts.find((artifact) => artifact && isSha256(artifact.sha256)
      && /\.xlsx$/i.test(String(artifact.name ?? artifact.path ?? '')));
    if (xlsx) return xlsx.sha256.toLowerCase();
  }
  return null;
}

/** 规范化控制面产物 digest：去掉算法前缀（如 `sha256:`）并转小写；非 64 位十六进制视为无效。 */
function normalizeDigest(value) {
  if (typeof value !== 'string') return null;
  const hex = value.includes(':') ? value.slice(value.lastIndexOf(':') + 1) : value;
  const normalized = hex.trim().toLowerCase();
  return isSha256(normalized) ? normalized : null;
}

/** 控制面封存产物摘要 ↔ 磁盘实算 的判定（不读回执自由文本）。判定顺序：
 *  ① 任一有效 digest 等于磁盘实算 → ok；② 有产物指向该工作簿但有效 digest 都不等 → mismatch；
 *  ③ 没有产物指向该工作簿 → skipped（LEAD_SHA_FIELD_MISSING）。 */
export function leadArtifactVerdict({ generatedPath, diskSha, artifacts }) {
  const items = Array.isArray(artifacts) ? artifacts : [];
  if (items.some((artifact) => normalizeDigest(artifact?.digest) === diskSha)) {
    return { status: 'ok' };
  }
  const base = typeof generatedPath === 'string' ? basename(generatedPath).toLowerCase() : '';
  const pointsAtWorkbook = Boolean(base) && items.some((artifact) => {
    const name = typeof artifact?.name === 'string' ? artifact.name.toLowerCase() : '';
    const path = typeof artifact?.path === 'string' ? artifact.path.toLowerCase() : '';
    return name === base || path === base || name.endsWith(base) || path.endsWith(base);
  });
  if (pointsAtWorkbook) return { status: 'mismatch', reason: 'GENERATED_SHA_MISMATCH' };
  return { status: 'skipped', reason: 'LEAD_SHA_FIELD_MISSING' };
}

/** 请求控制面 `GET /runs/<leadRunId>/artifacts` 并返回产物数组；
 *  A7：复用既有受信操作员凭据通道（buildOperatorHeaders：Bearer + operator 转发头），
 *  凭据只进请求头，不打印、不落日志/产物；token 为空时不附加鉴权头（兼容无凭据单测/诊断），
 *  控制面 401/403 由非 2xx 分支 fail-closed；redirect:'error' 禁止跨源转发凭据。 */
async function fetchRunArtifacts({ controlBase, leadRunId, token = null, fetchImpl = globalThis.fetch }) {
  // CR03（A8）：入口/驱动显式传入已解析来源（无来源时显式 null → 拒，不回落默认地址）；
  // 仅未传参（undefined，历史直接调用/单测）保留 DEFAULT_CONTROL 兼容。
  const base = controlBase === undefined
    ? DEFAULT_CONTROL
    : (typeof controlBase === 'string' && controlBase.trim() ? controlBase.trim().replace(/\/+$/, '') : null);
  if (!base) throw new Error('CONTROL_SOURCE_MISSING');
  const tokenText = typeof token === 'string' ? token.trim() : '';
  const headers = tokenText
    ? { ...buildOperatorHeaders(tokenText), Accept: 'application/json' }
    : { 'Content-Type': 'application/json', Accept: 'application/json' };
  const response = await fetchImpl(`${base}/runs/${encodeURIComponent(leadRunId)}/artifacts`, {
    headers,
    redirect: 'error',
  });
  let text = '';
  try {
    text = typeof response.text === 'function' ? await response.text() : '';
  } catch {
    text = '';
  }
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  const items = Array.isArray(json?.items) ? json.items : Array.isArray(json) ? json : null;
  if (!response.ok || !Array.isArray(items)) {
    throw new Error(`PLATFORM_ARTIFACTS_HTTP_${response.status ?? 'UNKNOWN'}`);
  }
  return items;
}

/** 交付前强校验：locations.generatedPath 的实际 sha256 必须等于 lead 侧认定的摘要。
 *  认定顺序：回执 manifest 的结构化 sha 字段（保持原行为）→ 控制面封存产物 digest
 *  （GET /runs/<leadRunId>/artifacts）。不读回执 summary 自由文本；控制面不可达按 skipped 处理，不误判。 */
export async function verifyLeadGeneratedSha({ workspaceDir, generatedPath, formationView, controlBase, token = null, fetchImpl, log = () => {} }) {
  const leadRunId = findLeadRunId(formationView);
  if (!leadRunId || leadRunId === 'scoring') {
    log('lead 回执 sha 校验跳过：未找到 lead runId（LEAD_RUN_MISSING）');
    return skippedVerdict('LEAD_RUN_MISSING', leadRunId ?? null);
  }
  const resultPath = leadPlatformResultPath(workspaceDir, leadRunId);
  if (!resultPath || !existsSync(resultPath)) {
    log(`lead 回执 sha 校验跳过：platform-result 不存在（LEAD_RESULT_NOT_FOUND：${resultPath ?? '-'}）`);
    return skippedVerdict('LEAD_RESULT_NOT_FOUND', leadRunId);
  }
  let result;
  try {
    result = JSON.parse(readFileSync(resultPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    log('lead 回执 sha 校验跳过：platform-result 解析失败（LEAD_RESULT_INVALID）');
    return skippedVerdict('LEAD_RESULT_INVALID', leadRunId);
  }
  const actualSha = sha256File(generatedPath);
  if (!actualSha) {
    const message = `生成件不可读，无法核对 lead 写簿回执摘要：${generatedPath}`;
    log(message);
    return { checked: true, status: 'mismatch', blocking: true, reason: 'GENERATED_UNREADABLE', leadRunId, leadSha: null, actualSha: null, message };
  }
  // 回执 manifest 里若带结构化 sha 字段，仍优先与磁盘比对（保持原行为）。
  const manifestSha = extractLeadWorkbookSha(result, generatedPath);
  if (manifestSha) {
    if (manifestSha !== actualSha) {
      const message = `主笔稿 sha256 与 lead 写簿回执不一致（lead runId=${leadRunId}）：lead=${manifestSha} 磁盘=${actualSha}；主笔稿口径校验失败（${generatedPath}；整合终稿以控制面 verifiedArtifact QC 封存为准，不以此阻断合法新修订）`;
      log(message);
      return { checked: true, status: 'mismatch', blocking: true, reason: 'GENERATED_SHA_MISMATCH', leadRunId, leadSha: manifestSha, actualSha, message };
    }
    log(`lead 回执 sha 校验通过：sha256=${actualSha}（lead runId=${leadRunId}）`);
    return { checked: true, status: 'match', blocking: false, reason: null, leadRunId, leadSha: manifestSha, actualSha, message: null };
  }
  // 回执无结构化 sha：与控制面 run 结束时封存的产物摘要比对。
  let artifacts;
  try {
    artifacts = await fetchRunArtifacts({ controlBase, leadRunId, token, fetchImpl });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error ?? 'UNKNOWN');
    // CR03（A8）：未解析到唯一可信控制面来源时如实记 CONTROL_SOURCE_MISSING，不回落默认地址跨源。
    const reason = detail.startsWith('CONTROL_SOURCE_MISSING') ? 'CONTROL_SOURCE_MISSING' : 'PLATFORM_ARTIFACTS_UNAVAILABLE';
    log(`lead 回执 sha 校验跳过：控制面产物列表不可用（${reason}：${detail}）`);
    return skippedVerdict(reason, leadRunId, actualSha);
  }
  const verdict = leadArtifactVerdict({ generatedPath, diskSha: actualSha, artifacts });
  if (verdict.status === 'mismatch') {
    const message = `主笔稿 sha256 与控制面封存的工作簿产物摘要不一致（lead runId=${leadRunId}）：磁盘=${actualSha}；主笔稿口径校验失败（${generatedPath}；整合终稿以控制面 verifiedArtifact QC 封存为准，不以此阻断合法新修订）`;
    log(message);
    return { checked: true, status: 'mismatch', blocking: true, reason: verdict.reason, leadRunId, leadSha: null, actualSha, message };
  }
  if (verdict.status === 'ok') {
    log(`lead 回执 sha 校验通过：sha256=${actualSha}（lead runId=${leadRunId}，控制面产物摘要一致）`);
    return { checked: true, status: 'match', blocking: false, reason: null, leadRunId, leadSha: actualSha, actualSha, message: null };
  }
  log('lead 回执 sha 校验跳过：回执与控制面产物均缺少工作簿摘要（LEAD_SHA_FIELD_MISSING）');
  return skippedVerdict(verdict.reason, leadRunId, actualSha);
}
