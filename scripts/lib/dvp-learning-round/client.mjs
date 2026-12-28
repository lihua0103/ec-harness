/** HTTP 客户端：控制面与知识服务的最小请求面；凭据只放请求头，绝不打印或写入日志。 */
import { createHash, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { codedError } from './errors.mjs';

const DEFAULT_REVIEW_CREDENTIALS_FILE = fileURLToPath(
  new URL('../../../.runtime/platform-live/knowledge-review-driver.json', import.meta.url),
);
const REVIEW_PURPOSE = 'knowledge.review.accept';
const REVIEW_ACCEPT_PATH = '/review/candidates/accept';

export function buildOperatorHeaders(token) {
  if (typeof token !== 'string' || !token.trim()) throw new Error('OPERATOR_TOKEN_MISSING');
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'x-dsh-subject': 'operator:local-workbench',
    'x-dsh-kind': 'operator',
    'x-dsh-org': 'default',
    'x-dsh-region': 'default',
  };
}

async function parseResponse(response) {
  let text = '';
  try {
    text = typeof response.text === 'function' ? await response.text() : JSON.stringify(await response.json());
  } catch {
    text = '';
  }
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

function loadReviewCredentials() {
  const override = process.env.DSH_KNOWLEDGE_REVIEW_CREDENTIALS_FILE;
  const path = typeof override === 'string' && override.trim() ? override.trim() : DEFAULT_REVIEW_CREDENTIALS_FILE;
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw codedError('REVIEW_CREDENTIALS_UNAVAILABLE', path);
  }
}

function requireReviewText(credentials, field) {
  const value = credentials?.[field];
  if (typeof value !== 'string' || !value.trim()) throw codedError('REVIEW_CREDENTIALS_INVALID', field);
  return value.trim();
}

function requireReviewHeaderToken(credentials, field) {
  const value = requireReviewText(credentials, field);
  if (!/^[!-~]+$/.test(value)) throw codedError('REVIEW_CREDENTIALS_INVALID', field);
  return value;
}

/** 生成独立复核 operator 的签名接受请求：Ed25519 签名绑定实际 body 字节与呈现声明。 */
export function buildReviewAcceptRequest({ credentials, input }) {
  const keyId = requireReviewHeaderToken(credentials, 'keyId');
  const subjectService = requireReviewHeaderToken(credentials, 'subjectService');
  const audience = requireReviewHeaderToken(credentials, 'audience');
  const token = requireReviewText(credentials, 'token');
  const privateKeyPem = requireReviewText(credentials, 'privateKeyPem');
  const actorId = requireReviewText(credentials, 'actorId');
  const pluginId = typeof input?.pluginId === 'string' && input.pluginId.trim()
    ? input.pluginId.trim()
    : (typeof credentials.pluginId === 'string' && credentials.pluginId.trim() ? credentials.pluginId.trim() : 'dm-dvp');
  const orgId = typeof credentials.orgId === 'string' && credentials.orgId.trim() ? credentials.orgId.trim() : 'default';
  const region = typeof credentials.region === 'string' && credentials.region.trim() ? credentials.region.trim() : 'default';
  const projectId = typeof input?.projectId === 'string' && input.projectId.trim()
    ? input.projectId.trim()
    : (typeof credentials.projectId === 'string' && credentials.projectId.trim() ? credentials.projectId.trim() : '');
  const candidateId = typeof input?.candidateId === 'string' ? input.candidateId.trim() : '';
  const expectedRevision = input?.expectedRevision;
  if (!candidateId) throw codedError('REVIEW_CANDIDATE_ID_MISSING', 'candidateId');
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    throw codedError('REVIEW_REVISION_INVALID', 'expectedRevision');
  }
  if (!projectId) throw codedError('REVIEW_PROJECT_ID_MISSING', 'projectId');
  const purpose = typeof credentials.purpose === 'string' && credentials.purpose.trim()
    ? credentials.purpose.trim()
    : REVIEW_PURPOSE;
  if (!/^[!-~]+$/.test(purpose)) throw codedError('REVIEW_CREDENTIALS_INVALID', 'purpose');
  const body = {
    context: { pluginId, projectId, orgId, region },
    candidateId,
    expectedRevision,
  };
  const bodyText = JSON.stringify(body);
  const bodySha256 = createHash('sha256').update(bodyText).digest('hex');
  const now = Date.now();
  const presentation = JSON.stringify({
    subjectService,
    audience,
    keyId,
    purposes: [purpose],
    notBefore: new Date(now).toISOString(),
    notAfter: new Date(now + 60_000).toISOString(),
    delegation: { subject: actorId, kind: 'operator', projectId },
  });
  const payload = JSON.stringify([
    presentation, purpose, 'POST', REVIEW_ACCEPT_PATH, bodySha256, actorId, 'operator',
  ]);
  const signature = sign(null, Buffer.from(payload, 'utf8'), privateKeyPem).toString('base64');
  return {
    bodyText,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'x-dsh-service-presentation': presentation,
      'x-dsh-purpose': purpose,
      'x-dsh-service-signature': signature,
    },
  };
}

export function createClient({ controlBase, knowledgeBase, token, reviewCredentials, fetchImpl = globalThis.fetch }) {
  const controlHeaders = { 'Content-Type': 'application/json' };
  const knowledgeHeaders = () => buildOperatorHeaders(token);

  async function request(method, url, body, headers) {
    const init = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);
    return parseResponse(await fetchImpl(url, init));
  }

  const control = (method, path, body) => request(method, `${controlBase}${path}`, body, controlHeaders);
  const knowledge = (path, body) => request('POST', `${knowledgeBase}${path}`, body, knowledgeHeaders());
  async function acceptReviewCandidate(input) {
    if (reviewCredentials === null) throw codedError('REVIEW_CREDENTIALS_UNAVAILABLE', 'disabled');
    const credentials = reviewCredentials === undefined ? loadReviewCredentials() : reviewCredentials;
    const { bodyText, headers } = buildReviewAcceptRequest({ credentials, input });
    return parseResponse(await fetchImpl(`${knowledgeBase}${REVIEW_ACCEPT_PATH}`, {
      method: 'POST', headers, body: bodyText, redirect: 'error',
    }));
  }

  return {
    templateBySha: (input) => knowledge('/templates/by-sha', input),
    registerTemplate: (input) => knowledge('/templates/register', input),
    readKnowledge: (input) => knowledge('/knowledge/read', input),
    acceptOperator: (input) => knowledge('/acceptance/operator', input),
    acceptReviewCandidate,
    createWork: (body) => control('POST', '/works', body),
    startFormation: (workId, body) => control('POST', `/works/${encodeURIComponent(workId)}/formation`, body),
    getFormation: (workId) => control('GET', `/works/${encodeURIComponent(workId)}/formation`),
    // KENG-01：正式供稿证据只读回查，复用 getFormation 同一控制面通道；判定在服务端，脚本不本地兜底。
    getContributionEvidence: (workId) =>
      control('GET', `/works/${encodeURIComponent(workId)}/formation/contribution-evidence`),
    getRun: (runId) => control('GET', `/runs/${encodeURIComponent(runId)}`),
    getClinicalJudgments: (runId) => control('GET', `/runs/${encodeURIComponent(runId)}/clinical-judgments`),
  };
}
