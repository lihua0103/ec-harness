// 真实 UI 业务验证：启动真实 DSH web 外壳（含 platform-workbench bundle），
// 用 Playwright 以员工身份完成真实操作流，记录所有实际观察到的缺陷。
//
// 与 dsh-web-ui-probe.mjs 的区别：探针只观察结构；本脚本执行真实业务动作。
//
// 数据边界：只使用合成夹具文本（不含任何真实临床正文、项目标识、受试者信息）。
// 令牌处理：启动令牌只在本进程内存中从 stdout 读入并交给 page.goto，随即清空，不打印不落盘。
//
// 用法：
//   node scripts/ui-live-verify.mjs                 # 全流程
//   node scripts/ui-live-verify.mjs --stage probe    # 仅结构探测
//   node scripts/ui-live-verify.mjs --stage run      # 仅发起 Run
//   node scripts/ui-live-verify.mjs --keep           # 保留证据目录

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.UIV_PLAYWRIGHT_CORE || 'playwright-core')

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const upstream = path.join(projectRoot, 'upstream', 'deepseek-harness-git')
const home = process.env.UIV_DSH_HOME || path.join(projectRoot, '.runtime', 'dsh-home')
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const outDir = path.join(projectRoot, '.runtime', 'ui-live-verify', stamp)
fs.mkdirSync(outDir, { recursive: true })

const args = process.argv.slice(2)
const stage = args.includes('--stage') ? args[args.indexOf('--stage') + 1] : 'all'
if (!['probe', 'synthetic', 'all'].includes(stage)) throw new Error('UIV_STAGE_INVALID')
const port = Number(process.env.UIV_PORT || 3082)
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('UIV_PORT_INVALID')
/** 合成工作目录：真实存在的空目录（向导要求执行主机绝对路径；工作台只记录路径不读内容）。 */
const syntheticWorkspace = path.join(projectRoot, '.runtime', 'ui-live-verify', 'synthetic-workspace')
try { fs.mkdirSync(syntheticWorkspace, { recursive: true }) } catch {}

const redact = value => String(value)
  .replace(/(http:\/\/127\.0\.0\.1:\d+\/)\S+/g, '$1<redacted>')
  .replace(/[?&](token|key|secret)=[^\s&]+/gi, '&$1=<redacted>')
const findings = []
const record = (level, area, detail, evidence) => {
  detail = redact(detail)
  findings.push({ level, area, detail, ...(evidence ? { evidence } : {}), at: new Date().toISOString() })
  console.log(`[${level}] ${area}: ${detail}`)
}

// ── 1. 启动真实 web 外壳 ──────────────────────────────────────────────
// 诊断：保留 server 输出（不含令牌行，见下方脱敏）
const server = spawn(
  process.execPath,
  ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', 'web', '--host', '127.0.0.1', '--port', String(port), '--no-open'],
  { cwd: upstream, env: { ...process.env, DSH_HOME: home, PLATFORM_WORKBENCH_CONTROL_URL: process.env.UIV_CONTROL_URL ?? 'http://127.0.0.1:3197' }, stdio: ['ignore', 'pipe', 'pipe'] },
)

let output = ''
let launchUrl
server.stdout.on('data', (chunk) => {
  output += chunk.toString()
  if (launchUrl === undefined) {
    const match = output.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\S+)/)
    if (match) { launchUrl = match[1]; output = output.replaceAll(launchUrl, '<launch-url-redacted>') }
  }
})
server.stderr.on('data', (chunk) => { output += chunk.toString() })

const fail = (reason) => {
  record('P0', 'startup', reason)
  fs.writeFileSync(path.join(outDir, 'findings.json'), JSON.stringify({ findings, output: redact(output) }, null, 2))
  try { server.kill() } catch {}
  process.exit(1)
}

const deadline = Date.now() + 180_000
while (launchUrl === undefined) {
  if (server.exitCode !== null) fail(`web shell exited early (code ${server.exitCode})`)
  if (Date.now() > deadline) fail('no dsh web URL within 180s')
  await new Promise((r) => setTimeout(r, 250))
}
record('INFO', 'startup', '真实 DSH web 外壳已监听并给出启动地址')

let browser
let page
try {
  // 优先用本机已安装的 Chrome/Edge（仓库环境未下载 playwright 自带 chromium）。
  const executablePath = [
    process.env.UIV_BROWSER_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find((p) => p && fs.existsSync(p))
  browser = await chromium.launch({
    headless: process.env.UIV_HEADLESS === '1',
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })

  // 收集浏览器控制台错误
  const consoleErrors = []
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
  page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`))

  await page.goto(launchUrl, { waitUntil: 'domcontentloaded', timeout: 90_000 })
  launchUrl = undefined
  await page.waitForTimeout(8000)
  await page.screenshot({ path: path.join(outDir, '01-shell.png'), fullPage: true })

  // ── 2. 结构探测：工作台是否真的挂上 ────────────────────────────────
  const structure = await page.evaluate(() => {
    const text = document.body?.innerText ?? ''
    return {
      title: document.title,
      href: location.origin,
      textLength: text.length,
      // 工作台特征：侧栏 + 应用入口
      hasSidebar: !!document.querySelector('[class*="sidebar"], [data-slot*="sidebar"], aside'),
      // 真实界面用中文：工作索引/我的工作/新建工作 都是工作台特征；
      // DVP/Listing 是应用入口；同时保留英文以兼容不同语言。
      hasWorkbench: /工作索引|我的工作|工作台|Workbench|新建工作/i.test(text),
      hasAppEntry: /数据核查|Listing|DVP|DM DVP|DM Listing/i.test(text),
      hasConversation: !!document.querySelector('textarea, [contenteditable="true"]'),
      appIds: Array.from(document.querySelectorAll('[data-app-id], [data-testid*="app"]')).map((el) => el.getAttribute('data-app-id') ?? el.getAttribute('data-testid')).filter(Boolean).slice(0, 20),
      excerpt: text.slice(0, 3000),
    }
  })
  fs.writeFileSync(path.join(outDir, '02-structure.json'), JSON.stringify(structure, null, 2), 'utf8')

  if (!structure.hasWorkbench) record('P0', 'ui-mount', '页面未出现工作台特征文本（bundle 未挂载或渲染失败）', '02-structure.json')
  else record('INFO', 'ui-mount', `工作台渲染正常（textLength=${structure.textLength}）`)

  // 拉取控制面 API 侧事实（同一 shell 暴露的平台代理）
  const apiFacts = await page.evaluate(async () => {
    const paths = ['/platform-workbench/api/apps', '/platform-workbench/api/runs', '/platform-workbench/api/models']
    const out = {}
    for (const p of paths) {
      try {
        const res = await fetch(p, { credentials: 'same-origin' })
        out[p] = { status: res.status, body: (await res.text()).slice(0, 400) }
      } catch (e) { out[p] = { error: String(e) } }
    }
    return out
  })
  fs.writeFileSync(path.join(outDir, '03-api.json'), JSON.stringify(apiFacts, null, 2), 'utf8')
  for (const [p, v] of Object.entries(apiFacts)) {
    if (v.status !== 200) record('P1', 'api-proxy', `${p} 返回 ${v.status ?? v.error}`, '03-api.json')
  }

  if (stage === 'probe') {
    record('INFO', 'stage', '仅结构探测，跳过业务动作')
  } else {
    // ── 3. 真实业务路径：新建工作 5 步向导（项目→应用→工作目录→目标→确认）──
    const clickText = async (pattern) => page.evaluate((src) => {
      const re = new RegExp(src)
      const nodes = Array.from(document.querySelectorAll('button, a, [role="button"], li, label'))
      const target = nodes.find((el) => re.test((el.textContent ?? '').trim()) && !el.disabled)
      if (target) { target.click(); return (target.textContent ?? '').trim().slice(0, 40) }
      return null
    }, pattern.source)

    const opened = await clickText(/新建工作/)
    if (!opened) record('P0', 'ui-nav', '首页找不到「新建工作」入口（核心业务路径不可达）')
    else record('INFO', 'ui-nav', `已进入新建工作向导（${opened}）`)
    await page.waitForTimeout(3000)
    await page.screenshot({ path: path.join(outDir, '04-wizard-step1.png'), fullPage: true })
    const step1 = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 4000))
    fs.writeFileSync(path.join(outDir, '05-wizard-step1.txt'), step1, 'utf8')

    // 步骤 1：项目（合成项目名）
    const needProject = /还没有项目|项目名称/.test(step1)
    if (needProject) {
      const wizard = page.locator('section[aria-labelledby="ec-wb-new"]')
      await wizard.locator('.ec-wb-wizard .ec-wb-subform input').fill('UIV-SYNTH-PROJECT', { timeout: 5000 })
      await wizard.getByRole('button', { name: '创建项目', exact: true }).click({ timeout: 5000 })
      const selected = wizard.locator('select option:checked')
      await selected.waitFor({ state: 'attached', timeout: 8000 })
      if ((await selected.textContent())?.trim() !== 'UIV-SYNTH-PROJECT') throw new Error('SYNTHETIC_PROJECT_NOT_SELECTED')
      record('INFO', 'ui-flow', '合成项目创建后已选中')
    }
    await clickText(/下一步/)
    await page.waitForTimeout(2500)
    await page.screenshot({ path: path.join(outDir, '06-wizard-step2.png'), fullPage: true })

    // 步骤 2：应用（应列出 DVP/Listing 等已注册应用）
    const step2 = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 5000))
    fs.writeFileSync(path.join(outDir, '07-wizard-step2.txt'), step2, 'utf8')
    const apps = page.locator('.ec-wb-wizard select')
    const matcher = stage === 'synthetic' ? /合成探针应用/ : /数据核查|DVP|Listing/i
    const candidate = apps.locator('option').filter({ hasText: matcher }).first()
    const appValue = await candidate.getAttribute('value', { timeout: 5000 })
    if (!appValue) throw new Error('NO_MATCHING_WORKBENCH_APP')
    await apps.selectOption(appValue)
    if (await apps.inputValue() !== appValue) throw new Error('WORKBENCH_APP_NOT_SELECTED')
    record('INFO', 'ui-flow', '已选择应用 ' + appValue)
    await clickText(/下一步/)
    await page.waitForTimeout(2500)

    // 步骤 3：工作目录（项目未登记时补登一个合成目录）
    const step3 = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 5000))
    fs.writeFileSync(path.join(outDir, '08-wizard-step3.txt'), step3, 'utf8')
    if (/还没有工作目录|登记新的工作目录/.test(step3)) {
      const filledSpace = await page.evaluate((dir) => {
        // 必须限定在向导的登记子表单内：侧栏搜索框也用 ec-wb-input 类，
        // 直接 querySelectorAll('input.ec-wb-input') 会把搜索框算进来（实测踩中）。
        const scope = document.querySelector('.ec-wb-wizard details.ec-wb-subform')
        if (scope && !scope.open) scope.querySelector('summary')?.click()
        if (!scope) return false
        const inputs = Array.from(scope.querySelectorAll('input'))
        if (inputs.length < 2) return false
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
        setter?.call(inputs[0], 'UIV-SYNTH-SPACE')
        inputs[0].dispatchEvent(new Event('input', { bubbles: true }))
        setter?.call(inputs[1], dir)
        inputs[1].dispatchEvent(new Event('input', { bubbles: true }))
        return { name: inputs[0].value, path: inputs[1].value }
      }, syntheticWorkspace)
      if (!filledSpace) record('P1', 'ui-flow', '向导步骤3找不到工作目录输入框', '08-wizard-step3.txt')
      else {
        record('INFO', 'ui-flow', `步骤3 表单已填（名称=${filledSpace.name}，路径=${filledSpace.path}）`)
        await clickText(/^登记目录$/)
        await page.waitForTimeout(3000)
        const registered = await page.evaluate(() => {
          const select = document.querySelector('.ec-wb-wizard select')
          return { hasSelect: Boolean(select?.selectedOptions[0]?.textContent?.includes('UIV-SYNTH-SPACE')), options: select ? Array.from(select.options).map((o) => o.textContent) : [] }
        })
        if (registered.hasSelect) record('INFO', 'ui-flow', `向导步骤3：工作目录已登记并选中（${registered.options.join(' | ')}）`)
        else record('P1', 'ui-flow', '点击「登记目录」后未出现目录下拉（登记未生效）', '08-wizard-step3.txt')
      }
    }
    await clickText(/下一步/)
    await page.waitForTimeout(2000)

    // 步骤 4：目标（标题 + 完整目标）
    const step4 = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 4000))
    fs.writeFileSync(path.join(outDir, '09-wizard-step4.txt'), step4, 'utf8')
    const filledGoal = await page.evaluate(() => {
      // 同样限定在向导容器内，避开侧栏搜索框。
      const scope = document.querySelector('.ec-wb-wizard') ?? document
      const titleInput = scope.querySelector('input')
      const goalBox = scope.querySelector('textarea')
      const inpSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      const taSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      if (titleInput) { inpSetter?.call(titleInput, 'UIV 合成验证工作'); titleInput.dispatchEvent(new Event('input', { bubbles: true })) }
      if (goalBox) { taSetter?.call(goalBox, '合成验证目标：按方案与模板生成 DVP 候选规则清单，全部为合成数据。'); goalBox.dispatchEvent(new Event('input', { bubbles: true })) }
      return Boolean(titleInput && goalBox)
    })
    if (filledGoal) record('INFO', 'ui-flow', '向导步骤4：合成标题与目标已填写')
    else record('P1', 'ui-flow', '向导步骤4找不到标题/目标输入框', '09-wizard-step4.txt')
    await clickText(/下一步/)
    await page.waitForTimeout(2000)

    // 步骤 5：确认并创建。按钮文案是「创建工作」（步骤条上的「5. 确认」也是 button，
    // 必须精确匹配，否则会点到步骤条重新跳转）。
    const step5 = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 4000))
    fs.writeFileSync(path.join(outDir, '10-wizard-step5.txt'), step5, 'utf8')
    const confirmed = await page.evaluate(() => {
      const scope = document.querySelector('.ec-wb-wizard-actions') ?? document
      const nodes = Array.from(scope.querySelectorAll('button'))
      const target = nodes.find((el) => /^创建工作$|^创建$|^开始工作$/i.test((el.textContent ?? '').trim()) && !el.disabled)
      if (target) { target.click(); return (target.textContent ?? '').trim() }
      return null
    })
    if (confirmed) record('INFO', 'ui-flow', `向导步骤5：已点击「${confirmed}」`)
    else record('P1', 'ui-flow', '向导步骤5找不到「创建工作」按钮', '10-wizard-step5.txt')
    await page.waitForTimeout(8000)

    const opened2 = await page.evaluate(() => {
      const text = document.body?.innerText ?? ''
      return {
        hasConversation: !!document.querySelector('textarea, [contenteditable="true"]'),
        hasSend: /发送|Send/i.test(text),
        excerpt: text.slice(0, 5000),
      }
    })
    fs.writeFileSync(path.join(outDir, '11-after-create.txt'), opened2.excerpt, 'utf8')
    await page.screenshot({ path: path.join(outDir, '12-after-create.png'), fullPage: true })
    if (opened2.hasConversation && opened2.excerpt.includes('UIV 合成验证工作')) record('INFO', 'ui-flow', '工作创建后出现对话输入区（可发起 Run）')
    else record('P1', 'ui-flow', '工作创建后未出现对话输入区', '11-after-create.txt')
  }

  // ── 4. 汇总浏览器错误 ─────────────────────────────────────────────
  if (consoleErrors.length) {
    record('P1', 'browser-console', `${consoleErrors.length} 条控制台错误`, consoleErrors.slice(0, 5))
    fs.writeFileSync(path.join(outDir, '06-console-errors.json'), JSON.stringify(consoleErrors, null, 2), 'utf8')
  } else {
    record('INFO', 'browser-console', '无控制台错误')
  }

  await page.screenshot({ path: path.join(outDir, '99-final.png'), fullPage: true })
} catch (error) {
  record('P0', 'runtime', error && error.stack ? error.stack : String(error))
} finally {
  try { await browser?.close() } catch {}
  try { server.kill() } catch {}
}

// 转储 server 日志（脱敏：去掉启动令牌 URL 中的 token 段）
try {
  const redacted = redact(output)
    .replace(/(dsh web: http:\/\/127\.0\.0\.1:\d+\/)\S+/g, '$1<token-redacted>')
    .replace(/[?&](token|key|secret)=[^\s&]+/gi, '&$1=<redacted>')
  fs.writeFileSync(path.join(outDir, '07-server.log'), redacted, 'utf8')
  // bundle 加载判定不靠 server 日志文本（宿主成功加载时并不打印 bundle 名）；
  // 真凭据是 API 代理与工作台 DOM 渲染——两者都在上面已断言。这里只把错误行留档。
  const errorHints = redacted.split('\n')
    .filter((line) => /error|Error|failed|cannot|Cannot/i.test(line) && !/ExperimentalWarning|trace-warnings/.test(line))
    .slice(0, 40)
  fs.writeFileSync(path.join(outDir, '08-bundle-hints.txt'), errorHints.join('\n'), 'utf8')
  if (errorHints.length > 0) record('P1', 'server-log', `server 日志有 ${errorHints.length} 行错误痕迹`, '08-bundle-hints.txt')
} catch {}

const p0 = findings.filter((f) => f.level === 'P0')
const p1 = findings.filter((f) => f.level === 'P1')
const report = { stamp, stage, outDir, findings, summary: { p0: p0.length, p1: p1.length, info: findings.length - p0.length - p1.length } }
fs.writeFileSync(path.join(outDir, 'findings.json'), JSON.stringify(report, null, 2), 'utf8')
console.log(`\nUI-LIVE-VERIFY ${p0.length === 0 && p1.length === 0 ? 'OK' : 'DEFECTS'} P0=${p0.length} P1=${p1.length} evidence=${outDir}`)
process.exitCode = p0.length === 0 && p1.length === 0 ? 0 : 1