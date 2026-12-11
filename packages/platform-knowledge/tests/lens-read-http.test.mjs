// KNW-10 回归：/lens/read 路由——operator 经验证镜头读取候选（200，体含 finding 与 evidence），
// agent 主体在路由闸被拒（403 KNOWLEDGE_VALIDATION_FORBIDDEN），体缺 knowledgeId → 400
// KNOWLEDGE_LENS_REQUEST_INVALID。全部用临时目录合成库与本地 HTTP 服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { KnowledgeService, createKnowledgeServiceServer, headerIdentityAuthenticator } from '../lib/index.js';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const CANDIDATE_ID = 'k-lens-http';

const setup = async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-lens-read-http-'));
  const path = join(root, 'knowledge.sqlite');
  // 候选先经安全检查捕获落库（带租户主体，避免 NULL 行在租户检查里走兼容分支）；随后关闭写服务再开只读服务。
  const writer = new KnowledgeService(path, { safetyChecker: safeChecker });
  try {
    writer.capture({ pluginId: 'p', orgId: 'acme' }, safeSeed(CANDIDATE_ID));
  } finally {
    writer.close();
  }
  const service = new KnowledgeService(path);
  service.setLensViewerResolver((principal) =>
    principal.actorId === 'validator-1' && principal.orgId === 'acme'
      ? { role: 'qc', caseAuthorizations: [CANDIDATE_ID] }
      : undefined,
  );
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: 'secret-token' }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const call = async (route, { kind, body } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer secret-token',
        'x-dsh-subject': 'validator-1',
        'x-dsh-org': 'acme',
        'x-dsh-region': 'eu',
        ...(kind !== undefined ? { 'x-dsh-kind': kind } : {}),
      },
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, payload: await response.json() };
  };
  return { root, service, server, call };
};

const teardown = ({ root, service, server }) => {
  server.close();
  service.close();
  rmSync(root, { recursive: true, force: true });
};

test('operator 经 /lens/read 读取候选：200，体含 finding 与 evidence', async () => {
  const ctx = await setup();
  try {
    const ok = await ctx.call('/lens/read', { kind: 'operator', body: { knowledgeId: CANDIDATE_ID } });
    assert.equal(ok.status, 200);
    assert.equal(ok.payload.ok, true);
    assert.equal(ok.payload.result.finding.knowledgeId, CANDIDATE_ID);
    assert.equal(ok.payload.result.finding.locator, `knowledge:${CANDIDATE_ID}@1`);
    assert.equal('method' in ok.payload.result.finding, false);
    assert.equal(ok.payload.result.evidence.allowed, true);
    assert.equal(ok.payload.result.evidence.viewerRole, 'qc');
    assert.equal(ok.payload.result.evidence.viewerSubject, 'acme');
    assert.equal(ok.payload.result.evidence.channel, 'validation-lens');
  } finally {
    teardown(ctx);
  }
});

test('agent 主体经 /lens/read 被路由闸拒绝：403 KNOWLEDGE_VALIDATION_FORBIDDEN', async () => {
  const ctx = await setup();
  try {
    const denied = await ctx.call('/lens/read', { kind: 'agent', body: { knowledgeId: CANDIDATE_ID } });
    assert.equal(denied.status, 403);
    assert.equal(denied.payload.error, 'KNOWLEDGE_VALIDATION_FORBIDDEN');
  } finally {
    teardown(ctx);
  }
});

test('体缺 knowledgeId → 400 KNOWLEDGE_LENS_REQUEST_INVALID', async () => {
  const ctx = await setup();
  try {
    const invalid = await ctx.call('/lens/read', { kind: 'operator', body: { revision: 1 } });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.payload.error, 'KNOWLEDGE_LENS_REQUEST_INVALID');
  } finally {
    teardown(ctx);
  }
});
