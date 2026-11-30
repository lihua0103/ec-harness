// fixtures/s1-listing-rerun/run-suite.mts — 由 verify.mjs 经插件自带 tsx 执行。
// 以实装验证器（plugins/dm-listing/src/knowledge-validators.ts 的 comparisonMethodSuite）
// 回放其全部固定用例；用例输入与期望是冻结代码，不接受外部输入。
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const validatorUrl = pathToFileURL(join(repo, 'plugins', 'dm-listing', 'src', 'knowledge-validators.ts')).href;

const mod = await import(validatorUrl);
const suite = mod.comparisonMethodSuite;
const coverage = suite.coverage?.[0] ?? {};
const cases = [];
for (const testCase of suite.cases) {
  let status = 'FAIL';
  try {
    const got = await suite.execute({}, testCase);
    status = JSON.stringify(got) === JSON.stringify(testCase.expected) ? 'PASS' : 'FAIL';
  } catch (error) {
    status = `ERROR:${error instanceof Error ? error.message : String(error)}`;
  }
  cases.push({ id: testCase.id, group: testCase.group, status });
}
process.stdout.write(JSON.stringify({
  suiteId: suite.id,
  suiteVersion: suite.version,
  knowledgeId: coverage.knowledgeId,
  candidateDigest: coverage.candidateDigest,
  claims: coverage.claims ?? [],
  caseIds: coverage.evidence?.[0]?.caseIds ?? [],
  cases,
}) + '\n');