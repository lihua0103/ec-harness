/** REV-DSH r4-A CR-R01：正式评分前独立摘要对账单测——控制面 verifiedArtifact（独立 QC 封存）
 *  与冻结摘要、回执 digests.input、回执 artifact.sha256 四方一致才可进入正式评分；
 *  主笔稿（lead）摘要与终稿不同不阻断（合法新修订正例），缺 QC 封存（QC_SEAL_MISSING）拒。
 *  REV-DSH r5-A：补受权消费 run（resolveConsumerRunId，只认显式来源、不从 producer/lead 补）
 *  与 QC 同版封存判定（qcSealVerdict）契约单测。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reconcileFreezeReceipt } from '../lib/dvp-generation-round/project.mjs';
import { qcSealVerdict, resolveConsumerRunId } from '../lib/edc-build-round/project.mjs';
import { fetchAuthoritativeReceipt } from '../lib/delivery/receipt-client.mjs';

const SHA = (c) => c.repeat(64);
const receiptOf = (patch = {}) => ({
  digests: { input: SHA('c'), ...(patch.digests ?? {}) },
  artifact: { sha256: SHA('a'), ...(patch.artifact ?? {}) },
  ...patch.extra,
});

test('CR-R01 正向：QC 封存+冻结+输入摘要一致即放行（lead≠终稿不参与阻断）', () => {
  const verdict = reconcileFreezeReceipt({
    freezeDigest: SHA('1'),
    freezeInputDigest: SHA('c'),
    receipt: receiptOf(),
    sealSha: SHA('a'),
    // lead 摘要与终稿不同不再是对账入参：主笔稿是历史修订，终稿以 QC 封存为准。
  });
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.reasons, []);
  // sealSha 与回执一致时即使与主笔稿摘要完全不同也通过（合法新修订）。
  const newRevision = reconcileFreezeReceipt({
    freezeDigest: SHA('2'), freezeInputDigest: SHA('c'), receipt: receiptOf({ artifact: { sha256: SHA('f') } }), sealSha: SHA('f'),
  });
  assert.equal(newRevision.ok, true);
});

test('CR-R01 反向：缺 QC 封存、封存与回执不一致、冻结缺失/不一致均阻断', () => {
  // 缺 verifiedArtifact（不得以回执自身 sha 或主笔稿 sha 冒充 QC 封存）。
  const missingSeal = reconcileFreezeReceipt({
    freezeDigest: SHA('1'), freezeInputDigest: SHA('c'), receipt: receiptOf(), sealSha: null,
  });
  assert.equal(missingSeal.ok, false);
  assert.ok(missingSeal.reasons.includes('QC_SEAL_MISSING'));
  // QC 封存与回执 artifact.sha256 不一致（错版/覆盖）。
  const sealMismatch = reconcileFreezeReceipt({
    freezeDigest: SHA('1'), freezeInputDigest: SHA('c'), receipt: receiptOf(), sealSha: SHA('b'),
  });
  assert.ok(sealMismatch.reasons.includes('QC_SEAL_RECEIPT_DIGEST_MISMATCH'));
  // 冻结未启用（正式链缺证不放行）。
  assert.equal(reconcileFreezeReceipt({ freezeDigest: null, freezeInputDigest: null, receipt: receiptOf(), sealSha: SHA('a') }).ok, false);
  // 冻结输入摘要与回执 digests.input 不一致。
  assert.ok(reconcileFreezeReceipt({
    freezeDigest: SHA('1'), freezeInputDigest: SHA('d'), receipt: receiptOf(), sealSha: SHA('a'),
  }).reasons.includes('FREEZE_RECEIPT_INPUT_MISMATCH'));
  // 回执缺 digests.input（自证不完整）。
  assert.ok(reconcileFreezeReceipt({
    freezeDigest: SHA('1'), freezeInputDigest: SHA('c'), receipt: receiptOf({ digests: { input: null } }), sealSha: SHA('a'),
  }).reasons.includes('RECEIPT_INPUT_DIGEST_MISSING'));
});

test('REV-DSH r5-A：受权消费 run 只认显式映射/注入，缺失返回 null 绝不从 producer/lead 补', () => {
  assert.equal(resolveConsumerRunId({ consumerRuns: { P1: 'run-a' } }, { dir: 'P1' }), 'run-a');
  assert.equal(resolveConsumerRunId({ consumerRuns: { P1: ' run-a ' } }, { dir: 'P1' }), 'run-a');
  assert.equal(resolveConsumerRunId({ consumer: { consumerRunId: 'run-b' } }, { dir: 'P1' }), 'run-b');
  assert.equal(resolveConsumerRunId({ consumerRuns: { P1: 'run-a' }, consumer: { consumerRunId: 'run-b' } }, { dir: 'P2' }), 'run-b');
  // 缺映射即 null（调用方 fail-closed 记 CONSUMER_RUN_MISSING），即使项目对象带着 lead/producer runId。
  assert.equal(resolveConsumerRunId({ consumerRuns: {} }, { dir: 'P1', leadRunId: 'run-lead' }), null);
  assert.equal(resolveConsumerRunId({ consumerRuns: { P1: '' } }, { dir: 'P1' }), null);
  assert.equal(resolveConsumerRunId({ consumer: { consumerRunId: '  ' } }, { dir: 'P1' }), null);
  assert.equal(resolveConsumerRunId(null, { dir: 'P1' }), null);
  assert.equal(resolveConsumerRunId(undefined, null), null);
});

test('REV-DSH r5-A：QC 同版封存判定——一致 match，不一致 mismatch，缺摘要 missing', () => {
  assert.deepEqual(qcSealVerdict(SHA('a'), SHA('A')), { status: 'match', reason: null });
  assert.deepEqual(qcSealVerdict(SHA('a'), SHA('a')), { status: 'match', reason: null });
  assert.deepEqual(qcSealVerdict(SHA('a'), SHA('b')), { status: 'mismatch', reason: 'ARTIFACT_DIGEST_MISMATCH' });
  assert.equal(qcSealVerdict(null, SHA('a')).status, 'missing');
  assert.equal(qcSealVerdict(null, SHA('a')).reason, 'ACTUAL_DIGEST_MISSING');
  assert.equal(qcSealVerdict(SHA('a'), null).reason, 'QC_SEAL_MISSING');
  assert.equal(qcSealVerdict('nope', SHA('a')).reason, 'ACTUAL_DIGEST_MISSING');
  assert.equal(qcSealVerdict(SHA('a'), 'nope').reason, 'QC_SEAL_MISSING');
});

// ---------------------------------------------------------------------------
// A6/CR01：共享 receipt-client 复用既有受信操作员认证通道（Bearer + operator 转发头），
// 凭据只进请求头不打印/不落产物；401/无授权 fail-closed。
// ---------------------------------------------------------------------------
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

async function withHttpServer(handler, fn) {
  const requests = [];
  const server = createServer((req, res) => {
    req.resume();
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    handler(req, res);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn({ base, requests });
  } finally {
    await new Promise((done) => server.close(() => done()));
  }
}

function consumeBody({
  consumerRunId = 'run-consumer-1', sha = SHA('a'), serialRevision = 5, auditedRevision = 3,
} = {}) {
  return {
    receipt: {
      schemaVersion: 'final-receipt/v1',
      receiptId: 'receipt-1',
      state: 'ACTIVE',
      terminalState: 'COMPLETE',
      receiptType: 'final',
      identity: { tenantId: 't1', projectId: 'proj-1', artifactId: 'art-1', revision: serialRevision },
      revision: serialRevision,
      artifactId: 'art-1',
      parentReceiptId: 'audited-receipt-1',
      artifact: { sha256: sha },
    },
    verdict: { authorized: true, consumerRunId },
    // AP8：verifiedArtifact.revision = 权威 QC 审定版本 R=3；回执 identity.revision=存储流水 5。
    verifiedArtifact: { artifactId: 'art-1', revision: auditedRevision, sha256: sha },
  };
}

test('A6/CR01 共享 receipt-client：携带既有操作员凭据（Bearer+转发头）访问消费端点，本地 HTTP 成功且不泄凭据', async () => {
  const token = 'unit-fixture-synthetic-token-123';
  await withHttpServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.statusCode = 401;
      res.end('{}');
      return;
    }
    res.statusCode = 200;
    res.end(JSON.stringify(consumeBody()));
  }, async ({ base, requests }) => {
    const consumed = await fetchAuthoritativeReceipt({
      controlBase: `${base}/api`,
      projectId: 'proj-1',
      purpose: 'scoring',
      consumerRunId: 'run-consumer-1',
      revision: 3,
      runId: 'run-1',
      roundId: 'E1',
      token,
    });
    assert.equal(consumed.receipt.receiptId, 'receipt-1');
    assert.equal(consumed.receipt.identity.revision, 5);
    assert.equal(consumed.verdict.authorized, true);
    assert.equal(consumed.verifiedArtifact.revision, 3);
    assert.equal(consumed.verifiedArtifact.sha256, SHA('a'));
    assert.equal(requests.length, 1);
    assert.match(requests[0].url, /revision=3/);
    assert.equal(requests[0].headers.authorization, `Bearer ${token}`);
    assert.equal(requests[0].headers['x-dsh-kind'], 'operator');
    assert.equal(requests[0].headers['x-dsh-subject'], 'operator:local-workbench');
    assert.equal(JSON.stringify(consumed).includes(token), false);
  });
});

test('AP8 审定R3/流水5全链正例与错绑反例：按预期R核对、拒流水冒充R/缺R/错sha', async () => {
  const replyWith = (body) => async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
  const baseArgs = { controlBase: 'http://ctl/api', projectId: 'proj-1', purpose: 'scoring', consumerRunId: 'run-consumer-1' };
  const ok = await fetchAuthoritativeReceipt({ ...baseArgs, revision: 3, fetchImpl: replyWith(consumeBody()) });
  assert.equal(ok.receipt.identity.revision, 5);
  assert.equal(ok.verifiedArtifact.revision, 3);
  const expectInvalid = (body, revision) => assert.rejects(
    () => fetchAuthoritativeReceipt({ ...baseArgs, ...(revision === undefined ? {} : { revision }), fetchImpl: replyWith(body) }),
    (error) => error.code === 'FINAL_RECEIPT_INVALID',
  );
  // 预期传存储流水 5 ≠ 审定 R 3 → 拒。
  await expectInvalid(consumeBody(), 5);
  // 服务端把存储流水 5 当 verifiedArtifact.revision（审定 R 声明错绑）→ 拒。
  await expectInvalid(consumeBody({ auditedRevision: 5 }), 3);
  // 缺/非法审定 R → 拒。
  const missingR = consumeBody();
  missingR.verifiedArtifact.revision = null;
  await expectInvalid(missingR, 3);
  // QC 封存摘要与回执不符 → 拒。
  const badSha = consumeBody();
  badSha.verifiedArtifact.sha256 = SHA('b');
  await expectInvalid(badSha, 3);
});

test('AP10 parentReceiptId 强制绑定：首次/重放缺父、空父、与封存父不符均拒', async () => {
  const replyWith = (body) => async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
  const baseArgs = { controlBase: 'http://ctl/api', projectId: 'proj-1', purpose: 'scoring', consumerRunId: 'run-consumer-1' };
  const ok = await fetchAuthoritativeReceipt({ ...baseArgs, revision: 3, fetchImpl: replyWith(consumeBody()) });
  assert.equal(ok.receipt.parentReceiptId, 'audited-receipt-1');
  const missing = consumeBody();
  delete missing.receipt.parentReceiptId;
  const empty = consumeBody();
  empty.receipt.parentReceiptId = '   ';
  const mismatch = consumeBody();
  mismatch.verifiedArtifact.parentReceiptId = 'audited-other';
  for (const body of [missing, empty, mismatch]) {
    for (const revision of [undefined, 3]) {
      await assert.rejects(
        () => fetchAuthoritativeReceipt({ ...baseArgs, ...(revision === undefined ? {} : { revision }), fetchImpl: replyWith(body) }),
        (error) => error.code === 'FINAL_RECEIPT_INVALID',
      );
    }
  }
});

test('A6/CR01 共享 receipt-client：401（错/缺凭据）fail-closed，错误信息不含凭据', async () => {
  const token = 'unit-fixture-synthetic-token-401';
  await withHttpServer((req, res) => {
    res.statusCode = req.headers.authorization === `Bearer ${token}` ? 200 : 401;
    res.end('{}');
  }, async ({ base, requests }) => {
    await assert.rejects(
      () => fetchAuthoritativeReceipt({
        controlBase: `${base}/api`,
        projectId: 'proj-1',
        purpose: 'scoring',
        consumerRunId: 'run-consumer-1',
        token: 'unit-fixture-wrong-token',
      }),
      (error) => error.code === 'RECEIPT_SOURCE_UNAVAILABLE'
        && error.message.includes('401')
        && !error.message.includes('unit-fixture-wrong-token'),
    );
    await assert.rejects(
      () => fetchAuthoritativeReceipt({
        controlBase: `${base}/api`,
        projectId: 'proj-1',
        purpose: 'scoring',
        consumerRunId: 'run-consumer-1',
      }),
      (error) => error.code === 'RECEIPT_SOURCE_UNAVAILABLE' && !error.message.includes(token),
    );
    assert.equal(requests.length, 2);
    assert.equal(requests[0].headers.authorization, 'Bearer unit-fixture-wrong-token');
    assert.equal('authorization' in requests[1].headers, false);
  });
});

test('A6/CR01 共享 receipt-client：fetchImpl 兼容（无 token 不附加鉴权头），重定向拒绝不跨源转发', async () => {
  let seenInit = null;
  const consumed = await fetchAuthoritativeReceipt({
    controlBase: 'http://ctl/api',
    projectId: 'proj-1',
    purpose: 'scoring',
    consumerRunId: 'run-consumer-1',
    fetchImpl: async (url, init) => {
      seenInit = init;
      return { ok: true, status: 200, text: async () => JSON.stringify(consumeBody()) };
    },
  });
  assert.equal(seenInit.headers.Authorization, undefined);
  assert.equal(seenInit.headers['x-dsh-kind'], undefined);
  assert.equal(seenInit.redirect, 'error');
  assert.equal(consumed.receipt.receiptId, 'receipt-1');
  await withHttpServer((req, res) => {
    res.statusCode = 302;
    res.setHeader('Location', 'http://127.0.0.1:9/other-origin');
    res.end();
  }, async ({ base, requests }) => {
    await assert.rejects(
      () => fetchAuthoritativeReceipt({
        controlBase: `${base}/api`,
        projectId: 'proj-1',
        purpose: 'scoring',
        consumerRunId: 'run-consumer-1',
        token: 'unit-fixture-token-redirect',
      }),
      (error) => error.code === 'RECEIPT_SOURCE_UNAVAILABLE',
    );
    assert.equal(requests.length, 1);
  });
});

// ---------------------------------------------------------------------------
// A6/CR06：双入口 CLI 在控制面消费失败（401）时非零退出，不写正式评分产物、不泄漏 token。
// ---------------------------------------------------------------------------
function runNodeCli(scriptPath, args, env) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('close', (code) => done({ code, stdout, stderr }));
  });
}

function seedCliProject(dir) {
  const projectDir = join(dir, 'P1');
  writeFileSync(join(dir, 'registry.json'), JSON.stringify({ P1: { projectId: 'proj-1', shortName: 'P1' } }));
  for (const name of ['1-Protocal', '2-ALS', '3-CRF']) mkdirSync(join(projectDir, 'workspace', name), { recursive: true });
  writeFileSync(join(projectDir, 'workspace', '1-Protocal', 'protocol.docx'), 'protocol');
  writeFileSync(join(projectDir, 'workspace', '2-ALS', 'manual.xls'), 'manual-als');
  writeFileSync(join(projectDir, 'workspace', '3-CRF', 'crf.pdf'), 'crf');
  const draftDir = join(projectDir, 'workspace-edc', '4-EDC-BUILD', 'edc-build');
  mkdirSync(draftDir, { recursive: true });
  writeFileSync(join(draftDir, 'E1-draft.xml'), '<workbook/>');
  const baselineDir = join(projectDir, 'baseline', '4-Data Validation Plan');
  mkdirSync(baselineDir, { recursive: true });
  writeFileSync(join(baselineDir, 'manual.xlsx'), 'baseline-bytes');
  const dvpDir = join(projectDir, 'workspace', '4-DVP');
  mkdirSync(dvpDir, { recursive: true });
  const generatedPath = join(dvpDir, 'P1_DVP_R4_TemplateMatched.xlsx');
  writeFileSync(generatedPath, 'generated-bytes');
  const sha = createHash('sha256').update(readFileSync(generatedPath)).digest('hex');
  const resultDir = join(projectDir, 'workspace', '.platform', 'runs', 'run-lead-1');
  mkdirSync(resultDir, { recursive: true });
  writeFileSync(join(resultDir, 'platform-result.json'), JSON.stringify({ workbookSha256: sha }));
  return { projectDir, registryPath: join(dir, 'registry.json') };
}

function controlAndConsumeHandler(consumeStatus) {
  return (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const reply = (status, body) => {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(body));
    };
    const path = url.pathname;
    if (req.method === 'GET' && /^\/api\/projects\/[^/]+\/workspaces$/.test(path)) return reply(200, { items: [] });
    if (req.method === 'POST' && /^\/api\/projects\/[^/]+\/workspaces$/.test(path)) return reply(201, { workspaceId: 'ws-1' });
    if (req.method === 'POST' && path === '/api/works') return reply(201, { workId: 'work-1' });
    if (req.method === 'POST' && path === '/api/works/work-1/formation') return reply(201, { ok: true });
    if (req.method === 'GET' && path === '/api/works/work-1/formation') {
      return reply(200, {
        steps: [
          { stepId: 'lead', state: 'DONE', runId: 'run-lead-1' },
          { stepId: 'review', roleId: 'clinical.qc', state: 'DONE', runId: 'run-qc-1' },
        ],
      });
    }
    if (req.method === 'GET' && path === '/api/delivery/final-receipts/consume') return reply(consumeStatus, {});
    return reply(404, { code: 'API_ROUTE_NOT_FOUND' });
  };
}

test('A6/CR06 双入口 CLI：控制面消费 401 时两入口都非零退出、无正式落盘且带既有鉴权头', async () => {
  await withHttpServer(controlAndConsumeHandler(401), async ({ base, requests }) => {
    const dir = mkdtempSync(join(tmpdir(), 'receipt-cli-'));
    try {
      const { projectDir, registryPath } = seedCliProject(dir);
      const token = 'unit-fixture-cli-operator-token';
      const env = {
        SCORING_RECEIPT_AUTHORITY: '1',
        DSH_CONTROL_BASE: `${base}/api`,
        TEST_OPERATOR_TOKEN: token,
      };
      const edc = await runNodeCli(join(REPO_ROOT, 'scripts', 'edc-build-round.mjs'), [
        '--registry', registryPath, '--round', 'E1', '--projects', 'P1',
        '--control', `${base}/api`, '--knowledge', base, '--timeout-min', '1',
        '--token-env', 'TEST_OPERATOR_TOKEN', '--consumer-runs', 'P1=run-consumer-1',
      ], env);
      assert.notEqual(edc.code, 0, `EDC CLI 失败必须非零退出：${edc.stdout}\n${edc.stderr}`);
      assert.equal(edc.stdout.includes(token), false);
      assert.equal(edc.stderr.includes(token), false);
      const edcComparisonDir = join(projectDir, 'workspace-edc', '4-EDC-BUILD', 'comparison', 'E1');
      const edcSummary = JSON.parse(readFileSync(join(edcComparisonDir, 'build-round-summary.json'), 'utf8'));
      assert.equal(edcSummary.formalScoring, false);
      assert.ok(edcSummary.failureCodes.includes('RECEIPT_SOURCE_UNAVAILABLE'));
      assert.deepEqual(readdirSync(edcComparisonDir).filter((name) => !name.endsWith('.json')), []);

      const dvp = await runNodeCli(join(REPO_ROOT, 'scripts', 'dvp-generation-round.mjs'), [
        '--registry', registryPath, '--round', 'R4', '--projects', 'P1',
        '--control', `${base}/api`, '--timeout-min', '1',
        '--token-env', 'TEST_OPERATOR_TOKEN', '--consumer-runs', 'P1=run-consumer-1',
      ], env);
      assert.notEqual(dvp.code, 0, `DVP CLI 失败必须非零退出：${dvp.stdout}\n${dvp.stderr}`);
      assert.equal(dvp.stdout.includes(token), false);
      assert.equal(dvp.stderr.includes(token), false);
      const dvpCompareDir = join(projectDir, 'workspace', '4-DVP', 'comparison', 'R4');
      const dvpSummary = JSON.parse(readFileSync(join(dvpCompareDir, 'generation-round-summary.json'), 'utf8'));
      assert.equal(dvpSummary.formalScoring, false);
      assert.ok(dvpSummary.failureCodes.includes('RECEIPT_SOURCE_UNAVAILABLE'));
      assert.equal(existsSync(join(projectDir, 'comparison', 'R4')), false);

      const consumes = requests.filter((entry) => entry.url.startsWith('/api/delivery/final-receipts/consume'));
      assert.equal(consumes.length, 2);
      for (const entry of consumes) {
        assert.equal(entry.headers.authorization, `Bearer ${token}`);
        assert.equal(entry.headers['x-dsh-kind'], 'operator');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
