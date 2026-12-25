import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractLeadWorkbookSha,
  findLeadRunId,
  leadArtifactVerdict,
  verifyLeadGeneratedSha,
} from './formation.mjs';

const sha256Of = (content) => createHash('sha256').update(content).digest('hex');
const GENERATED_NAME = 'DVP-R10.xlsx';
const GENERATED_CONTENT = 'workbook-bytes-for-sha-check';
const DISK_SHA = sha256Of(GENERATED_CONTENT);
const TEMPLATE_SHA = sha256Of('template-master-workbook-not-the-deliverable');

const withTempDir = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'dvp-formation-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** 搭好 workspace/.platform/runs/<runId>/platform-result.json 与磁盘生成件，返回校验入参。 */
const prepareVerifyFixtures = (dir, { result }) => {
  const resultDir = join(dir, '.platform', 'runs', 'run-lead-1');
  mkdirSync(resultDir, { recursive: true });
  writeFileSync(join(resultDir, 'platform-result.json'), JSON.stringify(result));
  const generatedPath = join(dir, 'workspace', '4-DVP', GENERATED_NAME);
  mkdirSync(join(dir, 'workspace', '4-DVP'), { recursive: true });
  writeFileSync(generatedPath, GENERATED_CONTENT);
  const formationView = { steps: [{ stepId: 'lead', roleId: 'clinical.dm-programmer', runId: 'run-lead-1', state: 'DONE' }] };
  return { workspaceDir: dir, generatedPath, formationView };
};

const artifactsResponse = (items) => async (url) => ({ ok: true, status: 200, url, text: async () => JSON.stringify({ items }) });

test('leadArtifactVerdict：任一有效 digest 等于磁盘实算 → ok', () => {
  const verdict = leadArtifactVerdict({
    generatedPath: `/out/${GENERATED_NAME}`,
    diskSha: DISK_SHA,
    artifacts: [
      { name: 'protocol.pdf', digest: sha256Of('other-file') },
      { name: GENERATED_NAME, digest: DISK_SHA },
    ],
  });
  assert.deepEqual(verdict, { status: 'ok' });
});

test('leadArtifactVerdict：产物指向工作簿但 digest 不等 → mismatch', () => {
  const forPath = (artifact) => leadArtifactVerdict({
    generatedPath: `/out/${GENERATED_NAME}`,
    diskSha: DISK_SHA,
    artifacts: [artifact],
  });
  assert.deepEqual(forPath({ name: GENERATED_NAME, digest: sha256Of('overwritten') }),
    { status: 'mismatch', reason: 'GENERATED_SHA_MISMATCH' });
  assert.deepEqual(forPath({ path: `/sealed/run-lead-1/${GENERATED_NAME}`, digest: sha256Of('overwritten') }),
    { status: 'mismatch', reason: 'GENERATED_SHA_MISMATCH' });
});

test('leadArtifactVerdict：没有任何产物指向工作簿 → skipped', () => {
  const verdict = leadArtifactVerdict({
    generatedPath: `/out/${GENERATED_NAME}`,
    diskSha: DISK_SHA,
    artifacts: [{ name: 'protocol.pdf', digest: sha256Of('other-file') }],
  });
  assert.deepEqual(verdict, { status: 'skipped', reason: 'LEAD_SHA_FIELD_MISSING' });
});

test('leadArtifactVerdict：digest 带算法前缀或大小写不同仍判 ok，非法 digest 视为无效', () => {
  const verdict = leadArtifactVerdict({
    generatedPath: `/out/${GENERATED_NAME}`,
    diskSha: DISK_SHA,
    artifacts: [
      { name: GENERATED_NAME, digest: `sha256:${DISK_SHA.toUpperCase()}` },
      { name: 'junk.bin', digest: 'not-a-hex-digest' },
    ],
  });
  assert.deepEqual(verdict, { status: 'ok' });
});

test('verifyLeadGeneratedSha：回执无 sha 字段、summary 含模板母本摘要、控制面 digest 等于磁盘 → match', async () => {
  await withTempDir(async (dir) => {
    const result = {
      status: 'done',
      summary: `已生成工作簿，模板母本 sha256 ${TEMPLATE_SHA} 已登记，产物见附件。`,
      artifacts: [{ name: 'protocol.pdf', path: '/in/protocol.pdf' }],
    };
    const fixtures = prepareVerifyFixtures(dir, { result });
    assert.equal(extractLeadWorkbookSha(result, fixtures.generatedPath), null);
    const logs = [];
    const urls = [];
    const verdict = await verifyLeadGeneratedSha({
      ...fixtures,
      controlBase: 'http://ctl/api',
      fetchImpl: async (url) => { urls.push(url); return artifactsResponse([{ name: GENERATED_NAME, digest: DISK_SHA }])(url); },
      log: (line) => logs.push(line),
    });
    assert.equal(findLeadRunId(fixtures.formationView), 'run-lead-1');
    assert.deepEqual(urls, ['http://ctl/api/runs/run-lead-1/artifacts']);
    assert.equal(verdict.status, 'match');
    assert.equal(verdict.actualSha, DISK_SHA);
    assert.ok(logs.join('\n').includes(DISK_SHA));
    assert.ok(!logs.join('\n').includes(TEMPLATE_SHA));
  });
});

test('verifyLeadGeneratedSha：控制面产物指向工作簿但 digest 不等 → mismatch GENERATED_SHA_MISMATCH', async () => {
  await withTempDir(async (dir) => {
    const fixtures = prepareVerifyFixtures(dir, { result: { status: 'done', summary: '无结构化 sha 字段' } });
    const verdict = await verifyLeadGeneratedSha({
      ...fixtures,
      fetchImpl: artifactsResponse([{ name: GENERATED_NAME, digest: sha256Of('overwritten-by-later-step') }]),
    });
    assert.equal(verdict.status, 'mismatch');
    assert.equal(verdict.reason, 'GENERATED_SHA_MISMATCH');
    assert.equal(verdict.actualSha, DISK_SHA);
  });
});

test('verifyLeadGeneratedSha：控制面无产物指向工作簿 → skipped LEAD_SHA_FIELD_MISSING', async () => {
  await withTempDir(async (dir) => {
    const fixtures = prepareVerifyFixtures(dir, { result: { status: 'done', summary: '无结构化 sha 字段' } });
    const verdict = await verifyLeadGeneratedSha({
      ...fixtures,
      fetchImpl: artifactsResponse([{ name: 'protocol.pdf', digest: sha256Of('other-file') }]),
    });
    assert.equal(verdict.status, 'skipped');
    assert.equal(verdict.reason, 'LEAD_SHA_FIELD_MISSING');
    assert.equal(verdict.checked, false);
  });
});

test('verifyLeadGeneratedSha：控制面请求失败 → skipped PLATFORM_ARTIFACTS_UNAVAILABLE（不误判）', async () => {
  await withTempDir(async (dir) => {
    const fixtures = prepareVerifyFixtures(dir, { result: { status: 'done', summary: '无结构化 sha 字段' } });
    const networkFailure = await verifyLeadGeneratedSha({
      ...fixtures,
      fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
    });
    assert.equal(networkFailure.status, 'skipped');
    assert.equal(networkFailure.reason, 'PLATFORM_ARTIFACTS_UNAVAILABLE');
    const httpFailure = await verifyLeadGeneratedSha({
      ...fixtures,
      fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'boom' }),
    });
    assert.equal(httpFailure.status, 'skipped');
    assert.equal(httpFailure.reason, 'PLATFORM_ARTIFACTS_UNAVAILABLE');
  });
});

test('verifyLeadGeneratedSha：回执 manifest 带结构化 sha 时仍优先与磁盘比对（保持原行为）', async () => {
  await withTempDir(async (dir) => {
    let fetchCalls = 0;
    const fetchImpl = async () => { fetchCalls += 1; throw new Error('manifest 已有 sha，不应请求控制面'); };
    const mismatch = await verifyLeadGeneratedSha({
      ...prepareVerifyFixtures(dir, { result: { status: 'done', artifacts: [{ name: GENERATED_NAME, sha256: TEMPLATE_SHA }] } }),
      fetchImpl,
    });
    assert.equal(mismatch.status, 'mismatch');
    assert.equal(mismatch.reason, 'GENERATED_SHA_MISMATCH');
    assert.equal(mismatch.leadSha, TEMPLATE_SHA);
    assert.equal(fetchCalls, 0);
    const match = await verifyLeadGeneratedSha({
      ...prepareVerifyFixtures(dir, { result: { status: 'done', artifacts: [{ name: GENERATED_NAME, sha256: DISK_SHA }] } }),
      fetchImpl,
    });
    assert.equal(match.status, 'match');
    assert.equal(fetchCalls, 0);
  });
});
