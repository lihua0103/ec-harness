/** EL-05 消费复验客户端：从控制面拉取权威 FinalReceipt（消除脚本侧磁盘自证）。
 *  消费入口不得以本地 receipts/*.json 为准；控制面不可达或非 2xx 一律 fail-closed，
 *  不静默回退本地文件。凭据只进请求头，不打印不落日志。client.request 真实签名：
 *  request(method, url, body, headers) → { status, json, text }（见 dvp-learning-round/client.mjs）。 */
import { codedError } from '../dvp-learning-round/errors.mjs';
import { buildOperatorHeaders } from '../dvp-learning-round/client.mjs';

export const FINAL_RECEIPT_CONSUME_PATH = '/delivery/final-receipts/consume';

/** 控制面基地址：环境未配置返回 null（调用方据此决定是否允许磁盘回退——正式链不允许）。 */
export function controlBaseFromEnv(env = process.env) {
  const raw = env?.DSH_CONTROL_BASE;
  return typeof raw === 'string' && raw.trim() ? raw.trim().replace(/\/+$/, '') : null;
}

/** 拉取权威回执与消费判定：控制面完成 ACTIVE/资格/撤权动态复核并返回 receipt + verdict。
 *  返回 { receipt, verdict }；verdict.authorized=false 或 receipt.state!=='ACTIVE' 由调用方拒绝。
 *  网络失败/非 2xx/解析失败抛 RECEIPT_SOURCE_UNAVAILABLE / FINAL_RECEIPT_INVALID（fail-closed）。 */
export async function fetchAuthoritativeReceipt({
  controlBase,
  tenantId,
  projectId,
  artifactId,
  revision = null,
  purpose,
  consumerRunId,
  runId,
  roundId,
  token = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  const base = typeof controlBase === 'string' && controlBase.trim() ? controlBase.trim().replace(/\/+$/, '') : controlBaseFromEnv();
  if (!base) throw codedError('RECEIPT_SOURCE_UNAVAILABLE', 'DSH_CONTROL_BASE 未配置，正式链不得回退本地回执');
  for (const [field, value] of [['projectId', projectId], ['purpose', purpose]]) {
    if (typeof value !== 'string' || !value.trim()) throw codedError('FINAL_RECEIPT_INVALID', `consumer.${field} 缺失`);
  }
  const url = new URL(`${base}${FINAL_RECEIPT_CONSUME_PATH}`);
  // tenantId/artifactId 可选：控制面按鉴权主体与 run/round 解析身份，禁止调用方猜身份自报。
  if (typeof tenantId === 'string' && tenantId.trim()) url.searchParams.set('tenantId', tenantId.trim());
  url.searchParams.set('projectId', String(projectId));
  if (typeof artifactId === 'string' && artifactId.trim()) url.searchParams.set('artifactId', artifactId.trim());
  url.searchParams.set('purpose', String(purpose));
  if (revision !== null && revision !== undefined) url.searchParams.set('revision', String(revision));
  if (typeof consumerRunId === 'string' && consumerRunId.trim()) url.searchParams.set('consumerRunId', consumerRunId.trim());
  if (typeof runId === 'string' && runId.trim()) url.searchParams.set('runId', runId.trim());
  if (typeof roundId === 'string' && roundId.trim()) url.searchParams.set('roundId', roundId.trim());
  // A6/CR01：复用既有受信操作员凭据通道（Authorization + operator 转发头，见
  // dvp-learning-round/client.mjs buildOperatorHeaders）；凭据只进请求头，不打印、不落日志、
  // 不写产物。token 为空时不附加鉴权头（兼容无凭据单测/关态诊断），控制面 401/403 仍
  // 由下方非 2xx 分支 fail-closed 拒绝；redirect:'error' 保证不跨源转发凭据。
  const tokenText = typeof token === 'string' ? token.trim() : '';
  const headers = tokenText
    ? { ...buildOperatorHeaders(tokenText), Accept: 'application/json' }
    : { 'Content-Type': 'application/json', Accept: 'application/json' };
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw codedError('RECEIPT_SOURCE_UNAVAILABLE', `control-plane unreachable: ${error?.name ?? 'error'}`);
  }
  let text = '';
  try {
    text = typeof response.text === 'function' ? await response.text() : '';
  } catch {
    text = '';
  }
  if (!response.ok) {
    throw codedError('RECEIPT_SOURCE_UNAVAILABLE', `control-plane status ${response.status}`);
  }
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    throw codedError('FINAL_RECEIPT_INVALID', 'control-plane 响应不是 JSON');
  }
  const receipt = json?.receipt ?? null;
  if (!receipt || typeof receipt !== 'object') {
    throw codedError('FINAL_RECEIPT_INVALID', 'control-plane 响应缺 receipt');
  }
  if (receipt.schemaVersion !== 'final-receipt/v1') {
    throw codedError('FINAL_RECEIPT_INVALID', `schemaVersion=${String(receipt.schemaVersion)}`);
  }
  // D-CR02：消费判定必填且 fail-closed——缺 verdict、authorized!==true、consumerRunId 不精确
  // 一致一律拒绝，不得按「缺省已授权」放行。
  const verdict = json?.verdict ?? null;
  if (!verdict || typeof verdict !== 'object') {
    throw codedError('FINAL_RECEIPT_INVALID', 'control-plane 响应缺 verdict（消费判定缺失，不默认授权）');
  }
  if (verdict.authorized !== true) {
    throw codedError('FINAL_RECEIPT_INVALID', `verdict.authorized=${String(verdict.authorized)}（正式消费要求显式 authorized===true）`);
  }
  const requestedConsumerRunId = typeof consumerRunId === 'string' ? consumerRunId.trim() : '';
  if (requestedConsumerRunId && verdict.consumerRunId !== requestedConsumerRunId) {
    throw codedError('FINAL_RECEIPT_INVALID', `verdict.consumerRunId=${String(verdict.consumerRunId)} 与请求 consumerRunId 不一致`);
  }
  // AP8：verifiedArtifact.revision 是权威 QC 审定版本 R（不得是回执存储流水 receipt.identity.revision）；
  // 客户端按调用方持有的预期审定 R 核对且不信任响应单方自述；回执流水独立，不改签名/幂等内容。
  // AP10/PC：FinalReceipt v1 必须显式绑定 parentReceiptId=审定材料回执号；首次与重放缺父/空父一律拒。
  if (typeof receipt.parentReceiptId !== 'string' || !receipt.parentReceiptId.trim()) {
    throw codedError('FINAL_RECEIPT_INVALID', '回执缺 parentReceiptId（审定材料父ID缺失，不得放行）');
  }
  const verifiedArtifact = json?.verifiedArtifact ?? null;
  if (!verifiedArtifact || typeof verifiedArtifact !== 'object') {
    throw codedError('FINAL_RECEIPT_INVALID', 'control-plane 响应缺 verifiedArtifact（独立 QC 封存缺失，不得以回执自证）');
  }
  if (verifiedArtifact.parentReceiptId !== undefined && verifiedArtifact.parentReceiptId !== null
    && verifiedArtifact.parentReceiptId !== receipt.parentReceiptId) {
    throw codedError('FINAL_RECEIPT_INVALID', 'verifiedArtifact.parentReceiptId 与回执 parentReceiptId 不一致');
  }
  if (!/^[a-f0-9]{64}$/.test(String(verifiedArtifact.sha256 ?? ''))) {
    throw codedError('FINAL_RECEIPT_INVALID', 'verifiedArtifact.sha256 非法（QC 封存摘要缺失）');
  }
  const auditedRevision = Number(verifiedArtifact.revision);
  if (!Number.isSafeInteger(auditedRevision) || auditedRevision < 1) {
    throw codedError('FINAL_RECEIPT_INVALID', `verifiedArtifact.revision 非法（审定版本 R 缺失）：${String(verifiedArtifact.revision)}`);
  }
  if (verifiedArtifact.artifactId !== receipt.identity?.artifactId) {
    throw codedError('FINAL_RECEIPT_INVALID', 'verifiedArtifact 与回执身份（artifactId）不一致');
  }
  if (String(verifiedArtifact.sha256).toLowerCase() !== String(receipt.artifact?.sha256 ?? '').toLowerCase()) {
    throw codedError('FINAL_RECEIPT_INVALID', 'verifiedArtifact 与回执 artifact.sha256 不一致（QC 封存与回执不符）');
  }
  if (revision !== null && revision !== undefined) {
    const expectedRevision = Number(revision);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || expectedRevision !== auditedRevision) {
      throw codedError('FINAL_RECEIPT_INVALID', `verifiedArtifact.revision=${auditedRevision} 与预期审定版本 R=${String(revision)} 不一致`);
    }
  }
  return { receipt, verdict, verifiedArtifact };
}
