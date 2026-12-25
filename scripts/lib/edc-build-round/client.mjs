/** HTTP 客户端：控制面（工作/队形/Run/项目工作区）与知识服务（模板/知识/验收）的最小请求面；
 *  凭据只放知识服务请求头，绝不打印或写入日志。 */
import { buildOperatorHeaders } from '../dvp-learning-round/client.mjs';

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

export function createClient({ controlBase, knowledgeBase, token, fetchImpl = globalThis.fetch }) {
  const controlHeaders = { 'Content-Type': 'application/json' };
  const knowledgeHeaders = () => buildOperatorHeaders(token);

  async function request(method, url, body, headers) {
    const init = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);
    return parseResponse(await fetchImpl(url, init));
  }

  const control = (method, path, body) => request(method, `${controlBase}${path}`, body, controlHeaders);
  const knowledge = (path, body) => request('POST', `${knowledgeBase}${path}`, body, knowledgeHeaders());

  return {
    templateBySha: (input) => knowledge('/templates/by-sha', input),
    registerTemplate: (input) => knowledge('/templates/register', input),
    readKnowledge: (input) => knowledge('/knowledge/read', input),
    acceptOperator: (input) => knowledge('/acceptance/operator', input),
    listProjectWorkspaces: (projectId) => control('GET', `/projects/${encodeURIComponent(projectId)}/workspaces`),
    registerProjectWorkspace: (projectId, body) =>
      control('POST', `/projects/${encodeURIComponent(projectId)}/workspaces`, body),
    createWork: (body) => control('POST', '/works', body),
    startFormation: (workId, body) => control('POST', `/works/${encodeURIComponent(workId)}/formation`, body),
    getFormation: (workId) => control('GET', `/works/${encodeURIComponent(workId)}/formation`),
    getRun: (runId) => control('GET', `/runs/${encodeURIComponent(runId)}`),
    getClinicalJudgments: (runId) => control('GET', `/runs/${encodeURIComponent(runId)}/clinical-judgments`),
  };
}
