/** 原生会话显示层脱敏（2026-12-22 复验修复）。
 *
 *  Worker prompt 是平台写入会话的首条 user message，含 Run/Plan 哈希与本机绝对路径；原生会话
 *  由上游 `conversation.content` 工厂渲染，本包无法在数据层删改上游消息。这里做显示层最小
 *  掩码：对嵌入容器里的文本节点原位替换（不改节点结构、不碰输入控件、不拦截事件）——
 *  - 本机绝对路径（盘符+分隔符，含被截断单独残留的 `D:\`）→「工作区内路径」；
 *  - `Run/Plan [:：] <hash>`（纯 hex / UUID / `fs-…` runId）、
 *    `runId=/run:/planId=/plan:/taskBookHash=/digest= <hash>`、任意位置的 `fs-<hex>` →「[已隐藏]」；
 *  MutationObserver 跟随流式更新重新掩码；上游重渲染还原文本会被再次掩码。
 *  替代方案（数据层）：由宿主在会话载入时过滤首条 worker prompt——属于上游/后端改动，不在本包。
 */

export const MASKED_PATH_TEXT = '工作区内路径'
export const MASKED_HASH_TEXT = '[已隐藏]'

const LOCAL_PATH_PATTERN = /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'`<>|,，。；;）)]+/g
// 单独残留的盘符前缀（如被引号/截断拆开的 `D:\`）也要掩码。
const BARE_DRIVE_PATTERN = /(?<![A-Za-z0-9])[A-Za-z]:[\\/]/g
// Run/Plan 后面的哈希：纯 hex、UUID，以及 fs- 前缀的 runId（如 Run: fs-cfdd0eaa…）。
const RUN_PLAN_HASH_PATTERN = /\b(Run|Plan)(\s*[:：#=]?\s*)(fs-[0-9a-f-]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{8,64})\b/gi
// 键值形态：runId=/run:/planId=/plan:/digest… 同样覆盖 fs- 前缀 id。
const KEYED_HASH_PATTERN = /\b(runId|run|planId|plan|taskBookHash|digest)(\s*[:=]\s*)(fs-[0-9a-f-]+|[0-9a-f]{8,64})\b/gi
// 任何位置的 fs- 运行 id（fs-<hex>，可含连字符）：防止无标签残留（如裸 Run 哈希）。
const FS_RUN_ID_PATTERN = /\bfs-[0-9a-f]{6,}(?:-[0-9a-f]+)*\b/gi

/** 一段可见文本 → 掩码后的文本（纯函数）。普通文本、URL 与代码片段不受影响。 */
export function maskSessionText(text: string): string {
  return String(text ?? '')
    .replace(LOCAL_PATH_PATTERN, MASKED_PATH_TEXT)
    .replace(BARE_DRIVE_PATTERN, MASKED_PATH_TEXT)
    .replace(RUN_PLAN_HASH_PATTERN, (_match, label: string, separator: string) => `${label}${separator}${MASKED_HASH_TEXT}`)
    .replace(KEYED_HASH_PATTERN, (_match, key: string, separator: string) => `${key}${separator}${MASKED_HASH_TEXT}`)
    .replace(FS_RUN_ID_PATTERN, MASKED_HASH_TEXT)
}

const SKIP_TAGS = new Set(['TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'SCRIPT', 'STYLE'])

const editableAncestor = (node: Node): boolean => {
  let current: Node | null = node.parentNode
  while (current && current.nodeType === 1) {
    const element = current as Element
    if (element.tagName === 'TEXTAREA' || element.tagName === 'INPUT' || element.tagName === 'SELECT') return true
    if (typeof element.getAttribute === 'function' && element.getAttribute('contenteditable') === 'true') return true
    current = current.parentNode
  }
  return false
}

const maskTextNode = (node: Text): void => {
  const parent = node.parentElement
  if (parent && SKIP_TAGS.has(parent.tagName)) return
  if (editableAncestor(node)) return
  const value = node.nodeValue ?? ''
  const masked = maskSessionText(value)
  if (masked !== value) node.nodeValue = masked
}

/** 遍历 root 下的文本节点并原位掩码（不替换节点本身）。 */
export function maskSessionTree(root: Node): void {
  const doc = root.ownerDocument ?? (root as Document)
  const walker = doc.createTreeWalker(root, 4)
  let node = walker.nextNode() as Text | null
  while (node) {
    maskTextNode(node)
    node = walker.nextNode() as Text | null
  }
}

/** 在嵌入的原生会话容器上开启显示层掩码；返回清理函数（卸载/切换视图时断开观察）。 */
export function startSessionTextMask(root: HTMLElement): () => void {
  maskSessionTree(root)
  const View = root.ownerDocument?.defaultView ?? (globalThis as { window?: typeof window }).window
  const Observer = View?.MutationObserver ?? (globalThis as { MutationObserver?: typeof MutationObserver }).MutationObserver
  if (!Observer) return () => {}
  const observer = new Observer((records: MutationRecord[]) => {
    for (const record of records) {
      if (record.type === 'characterData') {
        if (record.target.nodeType === 3) maskTextNode(record.target as Text)
        continue
      }
      record.addedNodes.forEach((added) => {
        if (added.nodeType === 3) maskTextNode(added as Text)
        else if (added.nodeType === 1) maskSessionTree(added)
      })
    }
  })
  observer.observe(root, { childList: true, characterData: true, subtree: true })
  return () => observer.disconnect()
}
