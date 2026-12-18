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
  const build = home => run('setup-worker-profile.cjs', '--home', join(dir, home), '--knowledge-scopes', grantFile)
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
