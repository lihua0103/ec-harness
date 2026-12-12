\encoding UTF8
-- 知识资产字节列（补齐 PG 侧模板字节存储）。
-- 出处：knowledge_assets 在 knowledge-schema.sql:385 / schema-ladder.sql:573 只有引用元数据
--   （sha256/byte_size/media_type/relative_path），无字节列；SQLite 侧字节落在库外
--   knowledge-assets/<sha256>.bin。PG 侧连接契约没有资产根目录，故用 bytea 列承载字节。
-- 执行顺序：identity.sql -> schema-ladder.sql -> search-indexes.sql -> 本文件。
-- 可重放、幂等：重复执行不报错、不丢数据。

begin;

alter table knowledge_assets add column if not exists bytes bytea;

commit;
