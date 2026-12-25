// 上下文增强分块（Contextual Retrieval）的确定性文本构造。
// 出处：docs/KNOWLEDGE-UPGRADE-PLAN-20261221.md Phase 1「contextual chunking」行（Anthropic 分层采纳）。
// 确定性合同：只取 chunk 自带与相邻段的最小上下文（标题/文档路径/标题路径/上下文相邻段标题），
// 不依赖任何外部模型；同输入必同输出（回填幂等的指纹基础）。纯函数、无 I/O。
const { createHash } = require('node:crypto');

/** chunk 行形状：回填 store 的 listChunksAfter 返回行（真实 PG store 与 fake store 同形）。 */
function buildContextText(chunk) {
  const title = (chunk.title ?? '').trim() || docBasename(chunk.docPath ?? '');
  const lines = [`来源：${title}（${chunk.docPath ?? ''}）`];
  const headingPath = (chunk.headingPath ?? '').trim();
  if (headingPath) lines.push(`位置：${headingPath}`);
  else if ((chunk.heading ?? '').trim()) lines.push(`位置：${chunk.heading.trim()}`);
  const prevHeading = (chunk.prevHeading ?? '').trim();
  if (prevHeading) lines.push(`上文相邻段：${prevHeading}`);
  const nextHeading = (chunk.nextHeading ?? '').trim();
  if (nextHeading) lines.push(`下文相邻段：${nextHeading}`);
  return lines.join('\n');
}

/** 嵌入输入 = 上下文前缀 + 空行 + 正文；content_sha256 对该完整输入计算（内容变更即重算）。 */
function buildEmbeddingInput(chunk) {
  return `${buildContextText(chunk)}\n\n${chunk.body ?? ''}`;
}

function contentSha256(input) {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function docBasename(docPath) {
  const normalized = String(docPath ?? '').replaceAll('\\', '/');
  const base = normalized.split('/').pop() ?? '';
  return base.replace(/\.[^.]+$/, '');
}

module.exports = { buildContextText, buildEmbeddingInput, contentSha256 };
