import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = path => readFileSync(path, 'utf8')
const save = (path, data) => writeFileSync(path, JSON.stringify(data))
const run = (file, ...args) => spawnSync(process.execPath, [join(root, 'scripts', file), ...args], { encoding: 'utf8' })
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'policy-isolation-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('F28 worker scopes come from approved apps and restrictive grants', t => {
  const dir = temp(t)
  const grants = readdirSync(join(root, 'plugins')).flatMap(name => {
    const path = join(root, 'plugins', name, 'application.json')
    return existsSync(path) ? [{ pluginId: JSON.parse(read(path)).knowledgePluginId, projectIds: ['clinicalA'] }] : []
  })
  assert.ok(grants.some(grant => grant.pluginId === 'edc-build'))
  const grantFile = join(dir, 'scopes.json')
  // S-07 收口：生成器必须显式携带 deployment.json config.knowledgeStorePath 同值（测试内用临时部署值）。
  const build = home => run('setup-worker-profile.cjs', '--home', join(dir, home), '--knowledge-store', join(dir, 'knowledge', 'knowledge.sqlite'), '--knowledge-scopes', grantFile)
  save(grantFile, grants)
  const result = build('valid')
  assert.equal(result.status, 0, result.stderr)
  const patch = read(join(dir, 'valid/profiles/worker/cordis.patch.yml'))
  assert.doesNotMatch(patch, /allProjects: true/)
  assert.equal((patch.match(/projectIds: \["clinicalA"\]/g) || []).length, grants.length)
  save(grantFile, grants.filter(grant => grant.pluginId !== 'edc-build'))
  assert.notEqual(build('other').status, 0)
  assert.equal(existsSync(join(dir, 'other/profiles/worker')), false)
})

test('F29 repeated migrations preserve policy, tokens and tenant, rejecting changes and broken seals', t => {
  const dir = temp(t)
  const deployment = join(dir, 'deployment.json')
  const service = join(dir, 'knowledge-service.json')
  const policyFile = join(dir, 'release-policy.json')
  const storePath = join(dir, 'store.sqlite')
  const migrate = (...args) => run('workbench-deployment.cjs', '--knowledge-only', '--out', dir, ...args)
  save(deployment, { config: { knowledgeStorePath: storePath } })
  const policy = { policyVersion: 'approved', approvedBy: 'quality', allowAudienceRelease: false, allowDefaultPromote: false,
    minCanarySamples: 100, minObservationMs: 5000, expiresAt: '2000-01-01T00:00:00Z', maxShrinkRatio: 0.01 }
  save(policyFile, policy)
  const cfg = { host: '127.0.0.1', port: 4381, token: 'env:ORG_ACCESS', templateTenant: { orgId: 'A', region: 'TEST' },
    storePath, enforceReleasePolicy: true, releasePolicyFile: policyFile,
    releasePolicyDigest: createHash('sha256').update(read(policyFile)).digest('hex') }
  save(service, cfg)
  for (const args of [[], ['--release-policy-min-canary-samples', '100']]) {
    const result = migrate(...args)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(read(service)), cfg)
    assert.deepEqual(JSON.parse(read(policyFile)), policy)
  }
  assert.notEqual(migrate('--release-policy-min-canary-samples', '1').status, 0)
  save(policyFile, { ...policy, allowAudienceRelease: true })
  assert.notEqual(migrate().status, 0)
  assert.deepEqual(JSON.parse(read(service)), cfg)
})

test('F29 missing policy bootstraps with no release grant', t => {
  const dir = temp(t)
  save(join(dir, 'deployment.json'), { config: {} })
  const result = run('workbench-deployment.cjs', '--knowledge-only', '--out', dir)
  assert.equal(result.status, 0, result.stderr)
  const policy = JSON.parse(read(join(dir, 'release-policy.json')))
  assert.equal(policy.allowAudienceRelease, false)
  assert.equal(policy.allowDefaultPromote, false)
})

test('S-02 restart-control detaches start-control so the supervisor loop is never blocked', () => {
  const restart = read(join(root, 'scripts', 'restart-control-3096.ps1'))
  assert.match(restart, /Start-Process\b/, '重启脚本必须用 Start-Process 分离拉起 start-control')
  assert.match(restart, /start-control\.ps1/, '重启脚本仍须拉起 start-control.ps1')
  // start-control.ps1 里的 node 前台常驻：任何同步调用（& 调用操作符、-Wait/Wait-Process）
  // 都会把 supervise 守护循环整体阻塞，属回归。
  assert.doesNotMatch(restart, /(?:^|[\r\n;|])\s*&\s/, '禁止同步调用操作符 &')
  assert.doesNotMatch(restart, /-Wait\b|Wait-Process/, '不得等待分离进程退出')
  const supervise = read(join(root, 'scripts', 'supervise-services.ps1'))
  assert.match(supervise, /-File \$svc\.Script/, '守护循环应委托重启脚本执行')
  assert.doesNotMatch(supervise, /start-control\.ps1/, '守护循环不得直接同步拉起 start-control.ps1')
})

test('S-06 development-form NOTICE ships with non-managed output and is cleared once managed', t => {
  const dir = temp(t)
  // NOTICE 只在完整生成路径写/清：--knowledge-only 在装配前分叉（workbench-deployment.cjs:245），
  // 只动知识面工件，必须走完整生成验证随产 NOTICE。
  const notice = join(dir, 'DEVELOPMENT-FORM-NOTICE.txt')
  const dev = run('workbench-deployment.cjs', '--out', dir)
  assert.equal(dev.status, 0, dev.stderr)
  assert.equal(existsSync(notice), true, '非 --managed 产物必须随产开发形态 NOTICE')
  assert.match(read(notice), /NOT valid for managed dispatch or production/)
  // 同一 outDir 重新生成为受管形态时必须清掉历史 NOTICE，避免误导消费方。
  // 完整生成在检出既有权威工件时拒绝（workbench-deployment.cjs:263-265），按守卫给出的
  // 运维路径先移除两个权威工件再受管重生成，这正是清历史 NOTICE 分支的可达场景。
  rmSync(join(dir, 'knowledge-service.json'), { force: true })
  rmSync(join(dir, 'release-policy.json'), { force: true })
  // 受管部署要求 worker profile 无 allProjects:true（workbench-deployment.cjs:298-299）：
  // 与 F28 同口径先用 setup-worker-profile.cjs 生成显式授权的 profile，再交给受管生成。
  const grants = readdirSync(join(root, 'plugins')).flatMap(name => {
    const app = join(root, 'plugins', name, 'application.json')
    return existsSync(app) ? [{ pluginId: JSON.parse(read(app)).knowledgePluginId, projectIds: ['clinicalA'] }] : []
  })
  const grantFile = join(dir, 'scopes.json')
  save(grantFile, grants)
  const managedHome = join(dir, 'managed-home')
  const profile = run('setup-worker-profile.cjs', '--home', managedHome, '--knowledge-store', join(dir, 'knowledge', 'knowledge.sqlite'), '--knowledge-scopes', grantFile)
  assert.equal(profile.status, 0, profile.stderr)
  const managed = run('workbench-deployment.cjs', '--out', dir, '--managed', '--worker-home', managedHome)
  assert.equal(managed.status, 0, managed.stderr)
  assert.equal(existsSync(notice), false, '同一 outDir 转受管后历史 NOTICE 必须清掉')
})

test('S-05 knowledge-only migration rejects non-loopback hosts unconditionally', t => {
  const dir = temp(t)
  const deployment = join(dir, 'deployment.json')
  const service = join(dir, 'knowledge-service.json')
  const migrate = (...args) => run('workbench-deployment.cjs', '--knowledge-only', '--out', dir, ...args)
  // 既有 service 文件带非回环 host：迁移必须拒绝，且不得写回 127.0.0.1 把旧值洗白。
  save(deployment, { config: {} })
  save(service, { host: '10.1.2.3', port: 4381, storePath: join(dir, 'store.sqlite'), enforceReleasePolicy: true })
  assert.notEqual(migrate().status, 0)
  assert.equal(JSON.parse(read(service)).host, '10.1.2.3')
  // deployment URL 指向非回环：即使旧 config 已存在（此前该分支被跳过校验）也必须拒绝。
  save(service, { host: '127.0.0.1', port: 4381, storePath: join(dir, 'store.sqlite'), enforceReleasePolicy: true })
  save(deployment, { config: { knowledgeServiceUrl: 'http://10.9.8.7:4381' } })
  assert.notEqual(migrate().status, 0)
  assert.equal(JSON.parse(read(service)).host, '127.0.0.1')
})
