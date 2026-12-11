# 本项目固定约束

派执行者时，每份简报的【约束】原样带上下面四条；违反任一条即停止并回报。

1. 不改 `upstream/` 下任何文件。
2. 不读 `.runtime` 下的真实项目目录、数据库、凭据；不读 `_映射表*`、`_map_*`、报告原文字段、`_deliver` 产物。
3. 改过 `.ts/.tsx/.js/.mjs/.cjs` 源码后，在仓库根跑 `node scripts/check-development-standard.mjs` 且退出码 0。
4. `scripts/verify-all.cjs` 与浏览器/UI 真测这类重门禁，同一时间只跑一份。
