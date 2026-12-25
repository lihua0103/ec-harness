// KnowledgeAccess 读成员回归：HttpKnowledgeAccess.readCandidate 转发（方法/路径/请求体/
// 转发头/返回值/上游错误码带出）+ 真实服务往返；InProcessKnowledgeAccess 四个读成员直调
// service。全部用临时目录合成库与本地服务；/lens/read 是 operator 专用路由，主体走转发头。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  KnowledgeService,
  HttpKnowledgeAccess,
  InProcessKnowledgeAccess,
  createKnowledgeServiceServer,
  headerIdentityAuthenticator,
} from '../lib/index.js';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const CANDIDATE_ID = 'k-access-lens';
const LENS_PRINCIPAL = { actorId: 'validator-1', kind: 'operator', orgId: 'acme', region: 'eu' };

// 与 lens-read-http.test.mjs 同款装法：合成库 + 注入查看者名册 + 本地 HTTP 服务。
const setup = async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-access-read-'));
  const path = join(root, 'knowledge.sqlite');
  const writer = new KnowledgeService(path, { safetyChecker: safeChecker });
  try {
    writer.capture({ pluginId: 'p', orgId: 'acme', region: 'eu' }, safeSeed(CANDIDATE_ID));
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
  return { root, service, server, port: server.address().port };
};

const teardown = ({ root, service, server }) => {
  server.close();
  service.close();
  rmSync(root, { recursive: true, force: true });
};

test('HttpKnowledgeAccess.readCandidate：POST /lens/read，主体走转发头，请求体只带 knowledgeId（传了 revision 才带），错误码带出', async () => {
  // 假服务器逐字捕获请求：断言方法、路径、请求体、转发头与返回值；403 时回大写错误码。
  const seen = [];
  const fake = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const record = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'),
      };
      seen.push(record);
      res.setHeader('content-type', 'application/json');
      if (record.body.knowledgeId === 'forbidden') {
        res.statusCode = 403;
        res.end(JSON.stringify({ ok: false, error: 'KNOWLEDGE_VALIDATION_FORBIDDEN' }));
      } else {
        res.end(JSON.stringify({
          ok: true,
          result: { finding: { knowledgeId: record.body.knowledgeId }, evidence: { allowed: true } },
        }));
      }
    });
  });
  fake.listen(0, '127.0.0.1');
  await once(fake, 'listening');
  try {
    const access = new HttpKnowledgeAccess(`http://127.0.0.1:${fake.address().port}`, { token: 'secret-token' });
    const result = await access.readCandidate(LENS_PRINCIPAL, { knowledgeId: 'k-1' });
    assert.deepEqual(result, { finding: { knowledgeId: 'k-1' }, evidence: { allowed: true } });
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].url, '/lens/read');
    assert.deepEqual(seen[0].body, { knowledgeId: 'k-1' });
    assert.equal(seen[0].headers['x-dsh-subject'], 'validator-1');
    assert.equal(seen[0].headers['x-dsh-kind'], 'operator');
    await access.readCandidate(LENS_PRINCIPAL, { knowledgeId: 'k-1', revision: 2 });
    assert.deepEqual(seen[1].body, { knowledgeId: 'k-1', revision: 2 });
    await assert.rejects(
      () => access.readCandidate(LENS_PRINCIPAL, { knowledgeId: 'forbidden' }),
      /KNOWLEDGE_VALIDATION_FORBIDDEN/,
    );
  } finally {
    fake.close();
  }
});

test('HttpKnowledgeAccess.readCandidate 往返真实服务：finding 含 locator，evidence 记名册角色', async () => {
  const ctx = await setup();
  try {
    const access = new HttpKnowledgeAccess(`http://127.0.0.1:${ctx.port}`, { token: 'secret-token' });
    const result = await access.readCandidate(LENS_PRINCIPAL, { knowledgeId: CANDIDATE_ID });
    assert.equal(result.finding.knowledgeId, CANDIDATE_ID);
    assert.equal(result.finding.locator, `knowledge:${CANDIDATE_ID}@1`);
    assert.equal(result.evidence.allowed, true);
    assert.equal(result.evidence.viewerRole, 'qc');
    await assert.rejects(
      () => access.readCandidate({ actorId: 'validator-1', kind: 'agent' }, { knowledgeId: CANDIDATE_ID }),
      /KNOWLEDGE_VALIDATION_FORBIDDEN/,
    );
  } finally {
    teardown(ctx);
  }
});

test('InProcessKnowledgeAccess 四个读成员直调 service：引用为空、覆盖矩阵计 skipped、档案缺失 undefined、镜头读取放行', async () => {
  const ctx = await setup();
  try {
    const access = new InProcessKnowledgeAccess(ctx.service);
    assert.deepEqual(await access.runCitationFacts('run-none'), []);
    const coverage = await access.coverageFacts(LENS_PRINCIPAL);
    assert.equal(coverage.facts.length, 0);
    assert.equal(coverage.skipped, 1); // safeSeed 是非卡记录：有记录但无可展开 appliesTo
    assert.equal(await access.projectProfile('proj-missing'), undefined);
    const lens = await access.readCandidate(LENS_PRINCIPAL, { knowledgeId: CANDIDATE_ID });
    assert.equal(lens.finding.knowledgeId, CANDIDATE_ID);
    assert.equal(lens.evidence.allowed, true);
    assert.equal(lens.evidence.viewerRole, 'qc');
  } finally {
    teardown(ctx);
  }
});
