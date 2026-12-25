/** ACTCLI1 按案激活证据正式签名客户端适配器（只读 POST /knowledge/activation-evidence/by-proposal）。
 *  - 固定可信服务身份与签发端口：presentation、签名与服务凭据只由注入的签发依赖产出；
 *    本模块不写死签名算法、不伪造生产凭据、不接受查询自报授权。
 *  - 签发输入绑定实际发送字节与方法路径；签发/证明缺失或形状不符绝不发起请求。
 *  - 固定可信服务 URL、仅指定 POST、禁跳转；超时与异常响应显式抛错，不回显临床正文。 */
import { createHash } from 'node:crypto';
import { ACTIVATION_EVIDENCE_ROUTE } from '../http.js';
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const SHA64 = /^[a-f0-9]{64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const MAX_RESPONSE_BYTES = 1_000_000;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const DEFAULT_TIMEOUT_MS = 10_000;
export interface ActivationEvidenceClientIdentity {
  readonly actorId: string;
  readonly orgId: string;
  readonly region: string;
}
/** 签发端口输入：实际发送的方法、路径、正文字节文本与摘要、固定服务身份。 */
export interface ActivationEvidenceIssueRequest {
  readonly method: 'POST';
  readonly path: typeof ACTIVATION_EVIDENCE_ROUTE;
  readonly body: string;
  readonly bodySha256: string;
  readonly actorId: string;
  readonly kind: 'service';
  readonly orgId: string;
  readonly region: string;
}
export interface ActivationEvidenceIssuedCredential {
  /** 原样作为 x-dsh-service-presentation 头发送的 JSON 文本。 */
  readonly presentation: string;
  readonly purpose: string;
  readonly signature: string;
  readonly authorization: string;
}
export type ActivationEvidenceCredentialIssuer = (
  request: Readonly<ActivationEvidenceIssueRequest>,
) => ActivationEvidenceIssuedCredential | Promise<ActivationEvidenceIssuedCredential>;
export interface ActivationEvidenceClientOptions {
  readonly baseUrl: string;
  readonly identity: ActivationEvidenceClientIdentity;
  readonly issue: ActivationEvidenceCredentialIssuer;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}
export interface ActivationEvidenceScope {
  readonly orgId: string;
  readonly region: string;
  readonly pluginId: string;
}
export interface ActivationEvidenceKnowledge {
  readonly entryId: string;
  readonly revision: number;
  readonly contentDigest: string;
}
export interface ActivationEvidenceRequestInput {
  readonly projectId: string;
  readonly runId: string;
  readonly correctionId: string;
  readonly artifactRef: string;
  readonly artifactDigest: string;
  readonly knowledge: ActivationEvidenceKnowledge;
}
export type ActivationEvidenceClientVerdict =
  | { readonly kind: 'VALID'; readonly evidence: { readonly activationAt: string } }
  | { readonly kind: 'NOT_FOUND' | 'INVALID' | 'UNAVAILABLE'; readonly reason: string };
export interface ActivationEvidenceClient {
  read(scope: unknown, input: unknown): Promise<ActivationEvidenceClientVerdict>;
}
/** 签发/验签共用的规范绑定串：绑定 presentation 原文、用途、方法、路径、实际字节摘要与主体。 */
export function activationEvidenceSigningMessage(input: {
  readonly presentation: string;
  readonly purpose: string;
  readonly method: 'POST';
  readonly path: string;
  readonly bodySha256: string;
  readonly actorId: string;
  readonly kind: 'service';
}): string {
  return [
    'actcli1.activation-evidence.v1',
    `presentation:${input.presentation}`,
    `purpose:${input.purpose}`,
    `method:${input.method}`,
    `path:${input.path}`,
    `bodySha256:${input.bodySha256}`,
    `actorId:${input.actorId}`,
    `kind:${input.kind}`,
  ].join('\n');
}
function clientError(code: string, cause?: unknown): Error & { code: string } {
  const error = Object.assign(new Error(code), { code });
  if (cause !== undefined) (error as Error & { cause?: unknown }).cause = cause;
  return error;
}
const plainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const boundedText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max && !value.includes('\0');
const headerText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max && !/[\r\n\0]/.test(value);
const positiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
function isCanonicalIso(value: string): boolean {
  if (!ISO.test(value)) return false;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return false;
  const iso = new Date(ms).toISOString();
  return iso === value || iso.replace('.000Z', 'Z') === value;
}
function parseBaseUrl(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 2048)
    throw clientError('ACTIVATION_EVIDENCE_CLIENT_CONFIG_INVALID');
  let url: URL;
  try { url = new URL(value); } catch { throw clientError('ACTIVATION_EVIDENCE_CLIENT_CONFIG_INVALID'); }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== ''
      || url.search !== '' || url.hash !== '' || url.pathname !== '/')
    throw clientError('ACTIVATION_EVIDENCE_CLIENT_CONFIG_INVALID');
  // 非回环一律只准 https；明文 http 仅限回环地址。
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname.toLowerCase()))
    throw clientError('ACTIVATION_EVIDENCE_CLIENT_CONFIG_INVALID');
  const target = new URL(ACTIVATION_EVIDENCE_ROUTE, url);
  if (target.origin !== url.origin || target.pathname !== ACTIVATION_EVIDENCE_ROUTE
      || target.search !== '' || target.hash !== '')
    throw clientError('ACTIVATION_EVIDENCE_CLIENT_CONFIG_INVALID');
  return target.toString();
}
function parseIdentity(value: unknown): ActivationEvidenceClientIdentity {
  if (!plainRecord(value)) throw clientError('ACTIVATION_EVIDENCE_CLIENT_CONFIG_INVALID');
  const actorId = value['actorId'];
  const orgId = value['orgId'];
  const region = value['region'];
  if (!boundedText(actorId, 200) || !boundedText(orgId, 160) || !boundedText(region, 160))
    throw clientError('ACTIVATION_EVIDENCE_CLIENT_CONFIG_INVALID');
  return Object.freeze({ actorId, orgId, region });
}
function parseScope(value: unknown): ActivationEvidenceScope {
  if (!plainRecord(value)) throw clientError('ACTIVATION_EVIDENCE_SCOPE_INVALID');
  const keys = Object.keys(value);
  if (keys.length !== 3 || !['orgId', 'region', 'pluginId'].every((key) => keys.includes(key)))
    throw clientError('ACTIVATION_EVIDENCE_SCOPE_INVALID');
  const orgId = value['orgId'];
  const region = value['region'];
  const pluginId = value['pluginId'];
  if (!boundedText(orgId, 160) || !boundedText(region, 160) || !boundedText(pluginId, 160))
    throw clientError('ACTIVATION_EVIDENCE_SCOPE_INVALID');
  return Object.freeze({ orgId, region, pluginId });
}
function parseInput(value: unknown): ActivationEvidenceRequestInput {
  const invalid = () => clientError('ACTIVATION_EVIDENCE_INPUT_INVALID');
  if (!plainRecord(value)) throw invalid();
  const keys = Object.keys(value);
  if (keys.length !== 6 || !['projectId', 'runId', 'correctionId', 'artifactRef', 'artifactDigest', 'knowledge']
    .every((key) => keys.includes(key))) throw invalid();
  const projectId = value['projectId'];
  const runId = value['runId'];
  const correctionId = value['correctionId'];
  const artifactRef = value['artifactRef'];
  const artifactDigest = value['artifactDigest'];
  if (!boundedText(projectId, 160) || !boundedText(runId, 160) || !boundedText(correctionId, 200)
      || !boundedText(artifactRef, 400) || typeof artifactDigest !== 'string' || !SHA64.test(artifactDigest))
    throw invalid();
  const knowledgeRaw = value['knowledge'];
  if (!plainRecord(knowledgeRaw)) throw invalid();
  const knowledgeKeys = Object.keys(knowledgeRaw);
  if (knowledgeKeys.length !== 3 || !['entryId', 'revision', 'contentDigest']
    .every((key) => knowledgeKeys.includes(key))) throw invalid();
  const entryId = knowledgeRaw['entryId'];
  const revision = knowledgeRaw['revision'];
  const contentDigest = knowledgeRaw['contentDigest'];
  if (!boundedText(entryId, 200) || !positiveInt(revision)
      || typeof contentDigest !== 'string' || !SHA64.test(contentDigest)) throw invalid();
  return { projectId, runId, correctionId, artifactRef, artifactDigest,
    knowledge: { entryId, revision, contentDigest } };
}
function parseCredential(raw: unknown, identity: ActivationEvidenceClientIdentity): ActivationEvidenceIssuedCredential {
  const invalid = () => clientError('ACTIVATION_EVIDENCE_CREDENTIAL_INVALID');
  if (!plainRecord(raw)) throw invalid();
  const keys = Object.keys(raw);
  if (keys.length !== 4 || !['presentation', 'purpose', 'signature', 'authorization']
    .every((key) => keys.includes(key))) throw invalid();
  const presentation = raw['presentation'];
  const purpose = raw['purpose'];
  const signature = raw['signature'];
  const authorization = raw['authorization'];
  if (!headerText(presentation, 8192) || !headerText(purpose, 160)
      || !headerText(signature, 8192) || !headerText(authorization, 4096)) throw invalid();
  if (!authorization.startsWith('Bearer ') || authorization.length <= 'Bearer '.length) throw invalid();
  let parsed: unknown;
  try { parsed = JSON.parse(presentation); } catch { throw invalid(); }
  if (!plainRecord(parsed)) throw invalid();
  const delegation = parsed['delegation'];
  const purposes = parsed['purposes'];
  if (typeof parsed['subjectService'] !== 'string' || parsed['subjectService'] !== identity.actorId
      || typeof parsed['audience'] !== 'string' || parsed['audience'].trim() === ''
      || typeof parsed['keyId'] !== 'string' || parsed['keyId'].trim() === ''
      || !Array.isArray(purposes) || purposes.some((item) => typeof item !== 'string') || !purposes.includes(purpose)
      || typeof parsed['notBefore'] !== 'string' || typeof parsed['notAfter'] !== 'string'
      || !Number.isFinite(Date.parse(parsed['notBefore'])) || !Number.isFinite(Date.parse(parsed['notAfter']))
      || !plainRecord(delegation) || typeof delegation['subject'] !== 'string'
      || delegation['subject'] !== identity.actorId || delegation['kind'] !== 'service') throw invalid();
  return Object.freeze({ presentation, purpose, signature, authorization });
}
function parseVerdict(value: unknown): ActivationEvidenceClientVerdict {
  const invalid = () => clientError('ACTIVATION_EVIDENCE_RESPONSE_INVALID');
  if (!plainRecord(value)) throw invalid();
  const kind = value['kind'];
  if (kind === 'VALID') {
    const keys = Object.keys(value);
    if (keys.length !== 2 || !keys.includes('evidence')) throw invalid();
    const evidence = value['evidence'];
    if (!plainRecord(evidence)) throw invalid();
    const evidenceKeys = Object.keys(evidence);
    if (evidenceKeys.length !== 1 || !evidenceKeys.includes('activationAt')) throw invalid();
    const activationAt = evidence['activationAt'];
    if (typeof activationAt !== 'string' || !isCanonicalIso(activationAt)) throw invalid();
    return { kind: 'VALID', evidence: { activationAt } };
  }
  if (kind === 'NOT_FOUND' || kind === 'INVALID' || kind === 'UNAVAILABLE') {
    const keys = Object.keys(value);
    if (keys.length !== 2 || !keys.includes('reason')) throw invalid();
    const reason = value['reason'];
    if (!boundedText(reason, 200)) throw invalid();
    return { kind, reason };
  }
  throw invalid();
}
function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(clientError('ACTIVATION_EVIDENCE_TIMEOUT')), ms);
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}
/** 字节流式限长读取：每读一段都受绝对截止约束；超限即触发取消（不等待 cancel 完成），
 *  即使注入流忽略 signal 或 cancel 永不返回也会按时拒绝，不晚返误绿。 */
async function readResponseText(
  response: Response,
  controller: AbortController,
  remaining: () => number,
): Promise<string> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await withDeadline(reader.read(), remaining());
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => undefined);
        controller.abort();
        throw clientError('ACTIVATION_EVIDENCE_RESPONSE_TOO_LARGE');
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    const code = error instanceof Error ? (error as { code?: string }).code : undefined;
    if (code === 'ACTIVATION_EVIDENCE_RESPONSE_TOO_LARGE') throw error;
    if (code === 'ACTIVATION_EVIDENCE_TIMEOUT' || controller.signal.aborted) {
      controller.abort();
      throw clientError('ACTIVATION_EVIDENCE_TIMEOUT', error);
    }
    throw clientError('ACTIVATION_EVIDENCE_TRANSPORT', error);
  }
  return Buffer.concat(chunks).toString('utf8');
}
function interpretResponse(status: number, text: string): ActivationEvidenceClientVerdict {
  let parsed: unknown; let parsedOk = false;
  if (text.trim() !== '' && text.length <= MAX_RESPONSE_BYTES) {
    try { parsed = JSON.parse(text); parsedOk = true; } catch { parsedOk = false; }
  }
  if (status < 200 || status >= 300) {
    const payload = parsedOk && plainRecord(parsed) ? parsed : undefined;
    const serverCode = payload !== undefined && typeof payload['error'] === 'string' && TOKEN.test(payload['error'])
      ? payload['error'] : undefined;
    throw clientError(serverCode ?? `ACTIVATION_EVIDENCE_HTTP_${status}`);
  }
  if (!parsedOk || !plainRecord(parsed)) throw clientError('ACTIVATION_EVIDENCE_RESPONSE_INVALID');
  const keys = Object.keys(parsed);
  if (keys.length !== 2 || !keys.includes('ok') || !keys.includes('result') || parsed['ok'] !== true)
    throw clientError('ACTIVATION_EVIDENCE_RESPONSE_INVALID');
  return parseVerdict(parsed['result']);
}
export function createActivationEvidenceClient(options: ActivationEvidenceClientOptions): ActivationEvidenceClient {
  if (!plainRecord(options)) throw clientError('ACTIVATION_EVIDENCE_CLIENT_CONFIG_INVALID');
  const target = parseBaseUrl(options.baseUrl);
  const identity = parseIdentity(options.identity);
  if (typeof options.issue !== 'function') throw clientError('ACTIVATION_EVIDENCE_CLIENT_CONFIG_INVALID');
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw clientError('ACTIVATION_EVIDENCE_CLIENT_CONFIG_INVALID');
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000)
    throw clientError('ACTIVATION_EVIDENCE_CLIENT_CONFIG_INVALID');
  const issuer = options.issue;
  const read = async (scopeInput: unknown, inputInput: unknown): Promise<ActivationEvidenceClientVerdict> => {
    const scope = parseScope(scopeInput);
    // 授权域只取固定服务身份；查询自报域不等一律拒绝，不静默改写。
    if (scope.orgId !== identity.orgId || scope.region !== identity.region)
      throw clientError('ACTIVATION_EVIDENCE_SCOPE_INVALID');
    const input = parseInput(inputInput);
    const body = JSON.stringify({
      pluginId: scope.pluginId,
      projectId: input.projectId,
      runId: input.runId,
      correctionId: input.correctionId,
      artifactRef: input.artifactRef,
      artifactDigest: input.artifactDigest,
      knowledge: {
        entryId: input.knowledge.entryId,
        revision: input.knowledge.revision,
        contentDigest: input.knowledge.contentDigest,
      },
    });
    const bodySha256 = createHash('sha256').update(Buffer.from(body, 'utf8')).digest('hex');
    const issueRequest: ActivationEvidenceIssueRequest = Object.freeze({
      method: 'POST', path: ACTIVATION_EVIDENCE_ROUTE, body, bodySha256,
      actorId: identity.actorId, kind: 'service', orgId: identity.orgId, region: identity.region,
    });
    // 签发、请求、读体共用同一截止时刻；签发超时或耗尽截止后绝不晚发请求。
    const deadline = Date.now() + timeoutMs;
    const remaining = (): number => {
      const left = deadline - Date.now();
      if (left <= 0) throw clientError('ACTIVATION_EVIDENCE_TIMEOUT');
      return left;
    };
    let issuedRaw: unknown;
    try {
      issuedRaw = await withDeadline(Promise.resolve().then(() => issuer(issueRequest)), remaining());
    } catch (error) {
      if (error instanceof Error && (error as { code?: string }).code === 'ACTIVATION_EVIDENCE_TIMEOUT') throw error;
      const record = typeof error === 'object' && error !== null ? error as { code?: unknown } : undefined;
      const preserved = typeof record?.code === 'string' && TOKEN.test(record.code) ? record.code : undefined;
      throw clientError(preserved ?? 'ACTIVATION_EVIDENCE_SIGNER_FAILED', error);
    }
    const credential = parseCredential(issuedRaw, identity);
    const controller = new AbortController();
    const left = remaining();
    const timer = setTimeout(() => controller.abort(), left);
    try {
      let response: Response;
      try {
        // 绝对截止同时包住 fetch 与读体：即使注入 fetch 忽略 signal 也不会无限等待或晚返误绿。
        response = await withDeadline(fetchImpl(target, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            authorization: credential.authorization,
            'x-dsh-service-presentation': credential.presentation,
            'x-dsh-purpose': credential.purpose,
            'x-dsh-service-signature': credential.signature,
          },
          body,
          redirect: 'error',
          signal: controller.signal,
        }), left);
      } catch (error) {
        const code = error instanceof Error ? (error as { code?: string }).code : undefined;
        if (code === 'ACTIVATION_EVIDENCE_TIMEOUT' || controller.signal.aborted) {
          controller.abort();
          throw clientError('ACTIVATION_EVIDENCE_TIMEOUT', error);
        }
        throw clientError('ACTIVATION_EVIDENCE_TRANSPORT', error);
      }
      const text = await readResponseText(response, controller, remaining);
      return interpretResponse(response.status, text);
    } finally {
      clearTimeout(timer);
    }
  };
  return { read };
}
