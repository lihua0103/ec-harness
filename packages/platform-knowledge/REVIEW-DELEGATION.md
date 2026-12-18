# 在托管控制面安装审核委托

本接线用于知识候选清单、单案复核与验收。受信部署设置 `NODE_ENV=production`，配置企业身份、固定机构和地区、当前项目岗位目录及 `knowledgeServiceUrl`。密钥由受信网关保管。控制面按授权项目逐一查询，审核人须持有平台 `reviewer` 和项目 `clinical.qc` 岗位。

| 服务端点 | 唯一签名用途 | 请求绑定 |
| --- | --- | --- |
| `POST /review/candidates` | `knowledge.review.read` | 上下文项目与清单项目相同。可用 `candidateId` 精确查询 |
| `POST /review/candidates/detail` | `knowledge.review.detail` | 项目、候选 ID 和期望修订。须有具名单案授权 |
| `POST /review/candidates/accept` | `knowledge.review.accept` | 项目、候选 ID 和期望修订 |

## 受信启动程序

部署方在自有预加载模块中安装一次。下例的 `review-gateway.mjs` 由部署方提供。通过 CLI 所在位置解析 `/access`，保证预加载模块与已编译入口使用同一模块实例。勿从包根入口或源码副本安装。预加载文件和启动参数只能由受信部署方管理。

```js
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { isMainThread } from 'node:worker_threads';

if (isMainThread) {
  const require = createRequire(process.argv[1]);
  const access = require.resolve('@ec-clinical/platform-knowledge/access');
  const { installKnowledgeReviewDelegation } = await import(pathToFileURL(access).href);
  const { issueReviewCredential } = await import('./review-gateway.mjs');
  installKnowledgeReviewDelegation({
    origin: 'https://gateway.example.invalid',
    subjectService: 'review-gateway',
    keyId: 'current-key',
    audience: 'knowledge',
    sign: issueReviewCredential,
  });
}
```

```sh
node --import /trusted/review-preload.mjs packages/platform-control/lib/api-cli.js \
  --entry hosted --deployment /trusted/deployment.json
```

自有宿主也可直接调用 `configureControlService(service, config, { reviewDelegation })`。签发器的 `origin` 必须与 `knowledgeServiceUrl` 的规范源完全一致，使用 HTTPS。本机隔离测试可使用 `127.0.0.1` 或 `[::1]` 的 HTTP 地址。签名请求拒绝重定向。仅配置 `knowledgeCaptureServiceUrl` 的投递通道不持有委托能力。

## 签发与核验

`issueReviewCredential(request, scope)` 在每次请求时检查主体、机构、地区、项目及操作授权，返回 `{ token, signature }` 或相应 Promise。对拒绝和不可用抛错。每次签发仅供当前操作者使用的短期 Bearer 凭据，禁止记录令牌、签名、密钥及正文。审核客户端拒绝复用配置的员工、服务和验证通道令牌。未安装或签发失败时，调用方收到 `KNOWLEDGE_SERVICE_PRESENTATION_DENIED`。

签名与既有 `verifyServiceSignature` 使用同一合同。签发器覆盖原始 `presentation` 文本、`purpose`、`method`、`path`、`bodySha256`、`actorId` 和 `kind`。正文摘要按发送的 UTF-8 字节计算。委托有效期 60 秒，绑定一个操作者、一个项目和一个用途。网关应独立核验授权、校准时钟，并拒绝撤销或重放的凭据。

知识服务宿主向 `startKnowledgeAuthority` 的第二参数或 `createKnowledgeServiceServer` 注入独立的 `serviceAuthenticator`、`serviceTrust`、`verifyServiceSignature`、`authorizeLearningProject` 和 `clinicalReviewAuthority`，并满足[生产安全接线](../../docs/PRODUCTION-TRUST-20261217.md)的其他要求。服务认证器由专属凭据解析同一操作者、租户和授权插件。上下文的 `review` 是审核路由标记，实际插件和项目由来源个案核对。授权器须独立核实当前岗位、原始纠正、工件及复核人独立性，成功后返回 `{ source, capturedAt, expiresAt }`。生产同进程审核使用按认证机构绑定的事务。

## 授权查看临床候选方法

1. 在签发器和知识服务的 `serviceTrust.acceptedPurposes` 启用 `knowledge.review.detail`，为 `authorizeLearningProject` 配置对应详情路由。签发器按 `scope.projectId`、`scope.knowledgeId` 和 `scope.revision` 核准该次操作。签名覆盖含 `context`、`candidateId` 和 `expectedRevision` 的完整请求体摘要。清单或验收用途均不能代用。
2. 在知识服务配置 `lensViewerDirectoryFile`。沿用 `dsh.lens-viewers/1` 名册，给具名复核人登记 `subject` 为认证后的完整 `actorId`、`role` 为 `qc`、`caseAuthorizations` 为允许检视的知识 ID 数组。名册通过 `generatedAt` 和 `validUntilDays` 限时，文件在启动时读取，更新后须重新加载。自有宿主可用 `service.setLensViewerResolver` 按请求查询当前单案授权。缺失、过期或授权范围不符均拒绝正文。
3. 控制面以已授权清单选定唯一项目和修订，调用 `access.readCandidate(principal, { knowledgeId, projectId, revision })`。同进程与远程均由知识服务重新核对租户、项目、来源、现行岗位、候选状态及修订，拒绝提案人和本次验证执行人自审。

仅在临床复核通过时，响应顶层增加 `reviewDetail: { method, contentDigest }`。正文只供当前复核查看，禁止缓存、导出或回流到提示、日志和审计。审计记录实际操作者、项目、修订和摘要。普通项目候选和原有知识服务 `/lens/read` 始终只返回 `finding` 和 `evidence`。生产远端代理没有项目委托时直接拒绝。

## 合成验证

从仓库根运行，依赖包应已按仓库顺序构建。最后两组使用仓库隔离 PG 运行器。

```sh
(cd packages/platform-knowledge && node build.mjs && node --test tests/review-delegation.test.mjs)
(cd packages/platform-control && node build.mjs)
node scripts/check-development-standard.mjs
node scripts/lib/isolated-pg.cjs node packages/platform-control/tests/review-delegation-hosted.test.mjs
(cd packages/platform-knowledge && node ../../scripts/lib/isolated-pg.cjs node --import tsx \
  --loader ./tests/src-loader.mjs --test --test-concurrency=1 tests/production-authority.test.mjs \
  tests/lens-read-http.test.mjs tests/lens-read-service.test.mjs)
```

第一组使用生产 HTTP 安全配置、临时 Ed25519 密钥和替身存储，核对凭据串用、签名内容、租户事务和重定向拒绝。第二组运行编译后的 hosted CLI、真实知识服务和双库 PG。控制面采用开发存储和合成企业身份，测试父进程按请求签发一次性凭据。第三组使用生产配置的低权限知识库登录，覆盖远程和同进程查看、名册撤权、用途混用、跨项目、修订不符、提案人自审、普通镜头保密和审计脱敏，并检查原镜头兼容性。这些测试不验证真实机构签发设施或临床放行。
