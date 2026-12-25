import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PlatformApiError } from '../src/api.js'
import { isKnowledgePresentationDenied } from '../src/client/knowledge-review.js'
import { t } from '../src/client/i18n.js'

// --- 知识审核 403（KNOWLEDGE_SERVICE_PRESENTATION_DENIED）→ 本地化可读错误态 ---

test('企业审核签发器未配置的错误码映射为部署缺口提示，其余错误码不映射', () => {
  assert.equal(isKnowledgePresentationDenied('KNOWLEDGE_SERVICE_PRESENTATION_DENIED'), true)
  assert.equal(isKnowledgePresentationDenied('KNOWLEDGE_SERVICE_UNAVAILABLE'), false)
  assert.equal(isKnowledgePresentationDenied(undefined), false)
})

test('denied 提示在 zh-CN 与 en-US 词典齐备且点明「非账号权限问题」语义', async () => {
  const zh = t('panel.knowledgeReview.deniedPresentation', 'zh-CN')
  const en = t('panel.knowledgeReview.deniedPresentation', 'en-US')
  assert.ok(zh.includes('签发器未配置'), 'zh 提示必须点明签发器未配置')
  assert.ok(zh.includes('不是当前账号权限问题'), 'zh 提示必须点明非权限问题')
  assert.ok(/not configured/.test(en), 'en message must name the missing issuer')
  assert.ok(/not a permission problem/.test(en), 'en message must disclaim an account-permission issue')
})

test('组件错误渲染分支接入 denied 映射并保留原始 message 兜底', async () => {
  const source = await readFile(new URL('../src/client/knowledge-review.tsx', import.meta.url), 'utf8')
  assert.ok(source.includes('isKnowledgePresentationDenied(error.code)'), 'error branch must consult the denied mapping')
  assert.ok(source.includes('panel.knowledgeReview.deniedPresentation'), 'denied branch must render the localized notice')
  assert.ok(source.includes('panel.knowledgeReview.loadFailed'), 'other errors keep the loadFailed prefix')
  // 平台 403 错误对象本身：code 可从 PlatformApiError 上取到（api.ts 合同）。
  const denied = new PlatformApiError('KNOWLEDGE_SERVICE_PRESENTATION_DENIED', 403, 'review delegation')
  assert.ok(isKnowledgePresentationDenied(denied.code))
})
