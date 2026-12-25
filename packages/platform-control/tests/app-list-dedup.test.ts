import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as ServiceModule from '../src/service.js'

/** listApps / workbenchApps 的出口去重是纯函数（不碰 this），直接在服务类原型上调用，
 *  避免为单测装配整个控制面服务；导出名用动态查找，不与具体类名耦合。 */
const ServiceClass = Object.values(ServiceModule).find(
  (candidate) => typeof candidate === 'function'
    && typeof (candidate as { prototype?: Record<string, unknown> }).prototype?.['latestReleasePerApp'] === 'function',
) as unknown as {
  prototype: {
    latestReleasePerApp: (apps: Array<Record<string, string>>) => Array<Record<string, string>>
    compareAppVersions: (a: string, b: string) => number
  }
}

const app = (appId: string, appVersion: string, state: 'ACTIVE' | 'REVOKED') => ({ appId, appVersion, state })

test('应用列表去重：同一 appId 多版本只保留最新版本（0.10 > 0.9 > 0.3 > 0.2）', () => {
  const deduped = ServiceClass.prototype.latestReleasePerApp.call(ServiceClass.prototype,[
    app('dm-dvp', '0.2.0', 'ACTIVE'),
    app('dm-dvp', '0.10.0', 'ACTIVE'),
    app('dm-dvp', '0.9.0', 'ACTIVE'),
    app('dm-dvp', '0.3.0', 'ACTIVE'),
    app('dm-listing', '1.0.0', 'ACTIVE'),
  ])
  assert.equal(deduped.length, 2)
  assert.deepEqual(deduped.map((row) => `${row.appId}@${row.appVersion}`), ['dm-dvp@0.10.0', 'dm-listing@1.0.0'])
})

test('应用列表去重：同版本并存时 ACTIVE 优先于 REVOKED', () => {
  const deduped = ServiceClass.prototype.latestReleasePerApp.call(ServiceClass.prototype,[
    app('dm-dvp', '0.3.0', 'REVOKED'),
    app('dm-dvp', '0.3.0', 'ACTIVE'),
    app('dm-dvp', '0.2.0', 'ACTIVE'),
  ])
  assert.equal(deduped.length, 1)
  assert.equal(deduped[0].state, 'ACTIVE')
})

test('应用列表去重：全 REVOKED 时按版本去重保留最新，REVOKED 行为保持', () => {
  const deduped = ServiceClass.prototype.latestReleasePerApp.call(ServiceClass.prototype,[
    app('dm-dvp', '0.1.0', 'REVOKED'),
    app('dm-dvp', '0.2.0', 'REVOKED'),
  ])
  assert.equal(deduped.length, 1)
  assert.equal(deduped[0].appVersion, '0.2.0')
  assert.equal(deduped[0].state, 'REVOKED')
})

test('版本比较：点分数字段按数值比较，补零等价（1.0 = 1.0.0，semver 同义）', () => {
  assert.ok(ServiceClass.prototype.compareAppVersions.call(ServiceClass.prototype, '0.10.0', '0.9.0') > 0)
  assert.ok(ServiceClass.prototype.compareAppVersions.call(ServiceClass.prototype, '0.9.0', '0.10.0') < 0)
  assert.equal(ServiceClass.prototype.compareAppVersions.call(ServiceClass.prototype, '1.0', '1.0.0'), 0)
  assert.ok(ServiceClass.prototype.compareAppVersions.call(ServiceClass.prototype, '1.0', '1.0.1') < 0)
  assert.equal(ServiceClass.prototype.compareAppVersions.call(ServiceClass.prototype, '1.0.0', '1.0.0'), 0)
})
