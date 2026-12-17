/** 存储层的纯编码助手（叶子模块）：canonical JSON、keyset 游标、修订号取值。
 *  独立成文件是因为 pg/ 存储模块要运行时引用这些值，而 store.ts 门面又 extends PgPlatformStore——
 *  值依赖挂回 store.js 会在模块环里撞 TDZ，pg 侧一律从这里取，store.ts 只做再导出。 */

/** 确定性 JSON 序列化：对象键排序后输出，是各记录 digest 的唯一口径（E4-2）。
 *  Exported so the service's catalog pagination and pg store modules encode identically. */
export const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, item[key]]),
      );
    }
    return item;
  });

/** E4-3 keyset cursor: opaque to clients, base64url of the sort key that produced the page.
 *  Exported so the service's catalog pagination encodes cursors the same way. */
export const encodeCursor = (t: string, id: string): string =>
  Buffer.from(JSON.stringify({ t, id }), 'utf8').toString('base64url');
export const decodeCursor = (cursor: string): { t: string; id: string } | null => {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { t?: unknown; id?: unknown };
    return typeof value.t === 'string' && typeof value.id === 'string' ? { t: value.t, id: value.id } : null;
  } catch {
    return null;
  }
};

/** 修订号：每次成功更新加一，读侧经这两个助手取（缺省按 1 算）。 */
export const workRevisionOf = (work: { revision?: number }): number => work.revision ?? 1;
export const approvalRevisionOf = (record: { revision?: number }): number => record.revision ?? 1;
