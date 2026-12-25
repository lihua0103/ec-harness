// ③ 平台模型目录：把源目录合并进现有 deployment.json。
// 口径：平台设置页是运行时目录的权威来源。本脚本只负责「补入源文件声明、且目录里还没有的条目」，
// 绝不删掉设置页新增的条目、不改平台已选的默认项（重启不再把 UI 配置覆盖回去）。
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { catalogEntries } = require('./render.cjs');

function deploymentPath(root) {
  return path.join(root, '.runtime', 'platform-live', 'deployment.json');
}

function loadDeployment(root) {
  return JSON.parse(readFileSync(deploymentPath(root), 'utf8'));
}

// S-04：deployment.json 不落凭据明文——token 只接受 `env:<变量名>` secretRef。
// 校验与 web 补丁（render.cjs）共用 source.cjs 的 requireSecretRef（平台侧
// packages/platform-control/src/config.ts:995-1006 同一形态：env: 前缀 + 合法环境变量名，
// 解析失败在配置校验期拒绝）。源文件里是明文值时直接拒绝合并，绝不把值写进产物或备份。
const { requireSecretRef } = require('./source.cjs');

function mergeDeployment(source, deployment, root = undefined) {
  const { routes } = source;
  const { catalogId } = routes.catalog;
  const existingEntries = Array.isArray(deployment.catalog.entries) ? deployment.catalog.entries : [];
  const entries = catalogEntries(source, existingEntries);
  deployment.catalog.catalogId = catalogId;
  deployment.catalog.entries = entries;
  // 默认项：model-routes.json 是唯一源（2026-12-18 用户裁定：部署默认必须是源文件声明的默认模型）。
  // 旧规则「保留平台已选默认」会在换源后把 defaultSelectionId 卡在旧模型（如 glm-5.4），故每次同步都重写。
  const sourceDefault = `model.${routes.default.model.replace(/\//g, '-')}`;
  deployment.catalog.defaultSelectionId = entries.some((e) => e.selectionId === sourceDefault)
    ? sourceDefault
    : (entries[0]?.selectionId ?? sourceDefault);

  // ADR-0005 知识管线：把知识投递面（3096 → 权威服务）的部署事实同步进 deployment.json。
  // knowledgeStorePath 是 Run 绑定的只读文件口（development-double），权威写面走 capture URL。
  const knowledge = routes.knowledge;
  if (knowledge) {
    // S-03：知识库路径从源声明（routes.knowledge.storePath）派生；源未声明时回退 `--root`
    // 派生（root/.runtime/nw-platform-web/platform/knowledge.sqlite）。两者都拿不到就拒绝
    // 合并——绝不硬编码任何机器的绝对路径。
    const storePath = typeof knowledge.storePath === 'string' && knowledge.storePath.trim()
      ? knowledge.storePath
      : (root !== undefined ? path.join(root, '.runtime', 'nw-platform-web', 'platform', 'knowledge.sqlite') : undefined);
    if (!storePath) throw new Error('routes.knowledge.storePath 缺失且未提供 --root，无法派生 knowledgeStorePath');
    deployment.config.knowledgeStorePath = storePath;
    deployment.config.knowledgeCaptureServiceUrl = `http://${knowledge.http.host}:${knowledge.http.port}`;
    // S-04：凭据只以 env 引用落盘（值不进产物与 .bak-sync 备份）。
    deployment.config.knowledgeServiceToken = requireSecretRef(knowledge.http.token, 'routes.knowledge.http.token');
    // DSH-006：服务间路由（含 /learning/capture-safe）走专用凭据，主体来自服务端封闭映射。
    const serviceCredential = (knowledge.http.serviceCredentials ?? [])[0];
    if (serviceCredential) {
      deployment.config.knowledgeServiceRouteToken = requireSecretRef(
        serviceCredential.token,
        'routes.knowledge.http.serviceCredentials[0].token',
      );
    }
  }
  return entries;
}

module.exports = { deploymentPath, loadDeployment, mergeDeployment };
