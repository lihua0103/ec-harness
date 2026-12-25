// 单一模型配置源（.runtime/model-routes.json）的读取、校验与派生纯函数。
const { readFileSync } = require('node:fs');
const path = require('node:path');

const q = (value) => `"${String(value).replace(/"/g, '\\"')}"`;

function routesPath(root) {
  return path.join(root, '.runtime', 'model-routes.json');
}

function validateRoutes(routes, file) {
  if (!routes || typeof routes !== 'object') throw new Error(`invalid model routes source: ${file}`);
  if (!routes.providers || typeof routes.providers !== 'object') throw new Error(`model routes missing providers: ${file}`);
  if (!routes.default || typeof routes.default !== 'object') throw new Error(`model routes missing default: ${file}`);
  if (!routes.catalog || typeof routes.catalog !== 'object') throw new Error(`model routes missing catalog: ${file}`);
  validateKnowledgeModelChannel(routes.embedding, 'embedding', file);
  validateKnowledgeModelChannel(routes.rerank, 'rerank', file);
}

// KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1（D1）：embedding/rerank 可选段白名单（缺省段 =
// 未配置 = disabled）。校验与 packages/platform-knowledge/src/embedding/privacy.ts 同口径（镜像规则，
// 改一处必须同步另一处）：默认仅 loopback/私网端点；外部端点必须 allowExternal:true + 非空
// privacyApprovalRef（脱敏+数据分级审批引用）；凭据只以 env: 引用落盘（S-04）。
const KNOWLEDGE_CHANNEL_KEYS = ['endpoint', 'model', 'dim', 'version', 'apiKeyEnv', 'timeoutMs', 'maxRetries', 'allowExternal', 'privacyApprovalRef'];

function isLocalEndpoint(endpoint) {
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const hostname = parsed.hostname.toLowerCase();
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return m.slice(1).every((o) => Number(o) <= 255)
      && (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
  }
  return hostname.endsWith('.local');
}

function validateKnowledgeModelChannel(channel, name, file) {
  if (channel === undefined) return;
  if (!channel || typeof channel !== 'object' || Array.isArray(channel)) {
    throw new Error(`model routes ${name} 必须是对象: ${file}`);
  }
  for (const key of Object.keys(channel)) {
    if (!KNOWLEDGE_CHANNEL_KEYS.includes(key)) throw new Error(`model routes ${name}.${key} 不在白名单: ${file}`);
  }
  if (name === 'embedding' && (!Number.isSafeInteger(channel.dim) || channel.dim < 1)) {
    throw new Error(`model routes embedding.dim 必须是正整数（model_id+dim+version 三元组身份）: ${file}`);
  }
  for (const key of ['endpoint', 'model', 'version']) {
    if (typeof channel[key] !== 'string' || channel[key].trim() === '') {
      throw new Error(`model routes ${name}.${key} 必须是非空字符串: ${file}`);
    }
  }
  for (const key of ['timeoutMs', 'maxRetries']) {
    if (channel[key] !== undefined && (!Number.isSafeInteger(channel[key]) || channel[key] < 1)) {
      throw new Error(`model routes ${name}.${key} 必须是正整数: ${file}`);
    }
  }
  if (channel.allowExternal !== undefined && typeof channel.allowExternal !== 'boolean') {
    throw new Error(`model routes ${name}.allowExternal 必须是布尔值: ${file}`);
  }
  if (channel.apiKeyEnv !== undefined) requireSecretRef(channel.apiKeyEnv, `routes.${name}.apiKeyEnv`);
  if (!isLocalEndpoint(channel.endpoint)) {
    if (channel.allowExternal !== true) {
      throw new Error(
        `model routes ${name}.endpoint 不在 loopback/私网白名单且未显式声明 allowExternal:true`
        + `（D1：默认本地/私有部署，禁云 API 传知识正文）: ${file}`,
      );
    }
    if (typeof channel.privacyApprovalRef !== 'string' || channel.privacyApprovalRef.trim() === '') {
      throw new Error(`model routes ${name}.privacyApprovalRef 必须是非空审批引用（外部通道前置门禁）: ${file}`);
    }
  }
}

function createSource(routes) {
  const providerEntries = Object.entries(routes.providers);

  function providersYaml(indent) {
    const pad = ' '.repeat(indent);
    const lines = [];
    for (const [name, p] of providerEntries) {
      lines.push(`${pad}${name}:`);
      lines.push(`${pad}  api: ${p.api}`);
      lines.push(`${pad}  baseURL: ${q(p.baseURL)}`);
      lines.push(`${pad}  apiKeyEnv: ${p.apiKeyEnv}`);
      lines.push(`${pad}  models:`);
      for (const m of p.models) {
        lines.push(`${pad}    - id: ${m.id}`);
        lines.push(`${pad}      name: ${q(m.name)}`);
        lines.push(`${pad}      contextWindow: ${m.contextWindow}`);
        lines.push(`${pad}      maxTokens: ${m.maxTokens}`);
        lines.push(`${pad}      input: [${(m.input || ['text']).join(', ')}]`);
        if (m.reasoningEfforts) {
          // pi-ai 期望的是 dict：reasoningEfforts: { low: "low", medium: "medium", high: "high" }
          // value = 该档位在线协议里的 wire 名称（Anthropic 就是同名），null = 不支持
          lines.push(`${pad}      reasoningEfforts:`);
          for (const e of m.reasoningEfforts) {
            lines.push(`${pad}        ${e}: ${q(e)}`);
          }
        }
      }
    }
    return lines.join('\n');
  }

  return { routes, providerEntries, providersYaml };
}

function loadSource(root) {
  const file = routesPath(root);
  const routes = JSON.parse(readFileSync(file, 'utf8'));
  validateRoutes(routes, file);
  return createSource(routes);
}

// S-04：凭据只以 `env:<变量名>` secretRef 落盘——deployment.json 与 web 补丁（cordis.patch.yml）
// 同一口径：env: 前缀 + 合法环境变量名。解析由消费方在启动期完成（平台侧
// packages/platform-control/src/config.ts:995-1006；知识服务/宿主侧
// packages/platform-knowledge/src/cordis.ts:610，env 缺失拒绝启动）。源文件里是明文值时
// 直接拒绝渲染或合并，绝不把值写进产物或 .bak-sync 备份。
function requireSecretRef(value, field) {
  if (typeof value !== 'string' || !value.startsWith('env:')) {
    throw new Error(
      `${field} 必须是 env:<变量名> 形式的凭据引用，拒绝把明文 token 写入产物（deployment.json / cordis.patch.yml）；`
      + '请把 .runtime/model-routes.json 中的明文值改为 env 引用',
    );
  }
  const name = value.slice('env:'.length);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`${field} 的环境变量名不合法：${value}`);
  return value;
}

module.exports = { q, requireSecretRef, routesPath, createSource, loadSource, validateRoutes, validateKnowledgeModelChannel };
