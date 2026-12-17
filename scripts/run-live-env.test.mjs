// run-live env 纯逻辑单元测试：控制面启动日志里 PG 目标行的解析（parseControlPgTarget）。
// 本文件不启动任何服务、不访问网络、不连 PG；只测纯函数。
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseControlPgTarget } from './lib/run-live/env.mjs'

test('parseControlPgTarget：解析真实启动行的 host/port/db', () => {
  const logText = '2026-12-16 其他启动行\nWorkbench ready: http://127.0.0.1:3197 (store: 127.0.0.1:34546/ecctlx_d85cb10025b8e84bc0f3d130, app: api-only)\n'
  assert.deepEqual(parseControlPgTarget(logText), {
    host: '127.0.0.1',
    port: 34546,
    database: 'ecctlx_d85cb10025b8e84bc0f3d130',
  })
})

test('parseControlPgTarget：多条启动行取最后一条', () => {
  const logText = [
    'Workbench ready: http://127.0.0.1:3197 (store: 127.0.0.1:34000/ecctlx_000000000000000000000001, app: api-only)',
    'Workbench ready: http://127.0.0.1:3197 (store: 127.0.0.1:34546/ecctlx_d85cb10025b8e84bc0f3d130, app: api-only)',
    '',
  ].join('\n')
  assert.equal(parseControlPgTarget(logText)?.database, 'ecctlx_d85cb10025b8e84bc0f3d130')
  assert.equal(parseControlPgTarget(logText)?.port, 34546)
})

test('parseControlPgTarget：不含目标的文本返回 null', () => {
  assert.equal(parseControlPgTarget('控制面启动中…\n监听 3197\n无 store 行\n'), null)
  assert.equal(parseControlPgTarget(''), null)
})

test('parseControlPgTarget：占位符 (pg-target-unresolved) 返回 null', () => {
  const logText = 'Workbench ready: http://127.0.0.1:3197 (store: (pg-target-unresolved), app: api-only)\n'
  assert.equal(parseControlPgTarget(logText), null)
})

test('parseControlPgTarget：缺库名或端口非正整数返回 null', () => {
  assert.equal(parseControlPgTarget('Workbench ready: http://127.0.0.1:3197 (store: 127.0.0.1:34546, app: api-only)\n'), null)
  assert.equal(parseControlPgTarget('Workbench ready: http://127.0.0.1:3197 (store: 127.0.0.1:0/ecctlx_x, app: api-only)\n'), null)
  assert.equal(parseControlPgTarget('Workbench ready: http://127.0.0.1:3197 (store: /ecctlx_x, app: api-only)\n'), null)
})
