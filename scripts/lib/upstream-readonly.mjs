// 上游只读纯判定：只比较调用方传入的 git 观测结果，不访问文件系统。

// 契约：judgeUpstreamState({ porcelainText, head, pinnedCommit }) 返回 { clean, problems }；porcelainText 的任何非空行（含 ?? 未跟踪文件）或 head 与 pinnedCommit 不一致都记入 problems，problems 为空即只读成立。
export function judgeUpstreamState({ porcelainText, head, pinnedCommit }) {
  const problems = [];
  const dirtyLines = (typeof porcelainText === 'string' ? porcelainText : '').split('\n').filter((line) => line.trim() !== '');
  if (dirtyLines.length > 0) problems.push(`上游检出有改动（含未跟踪文件）共 ${dirtyLines.length} 行：\n${dirtyLines.join('\n')}`);
  if (head !== pinnedCommit) problems.push(`上游 HEAD ${typeof head === 'string' && head !== '' ? head : '（未知）'} 与钉住提交 ${pinnedCommit} 不一致`);
  return { clean: problems.length === 0, problems };
}
