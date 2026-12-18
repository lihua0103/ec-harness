# 知识库单机构绑定与升级

知识事件使用全库唯一的前序摘要和事件序号。行级安全会隐藏另一机构的链头。每个物理知识库只能绑定一个机构。按机构分别提供独立数据库、服务配置和库外锚点文件。不能通过更改请求参数、执行 SET ROLE 或在同一库轮换组织来合并部署。

## 部署前

1. 停止调用方、后台投递和全部知识写入进程。记录当前版本、机构、权威 ID、最近一次验链结论和库外锚点位置。保留可独立恢复的完整数据库、配置和见证文件，演练恢复成功后继续。不得让只认识旧水位的程序与新版并发运行。
2. 确认目标是专用知识库。新建空库按顺序执行同目录的 identity.sql、schema-ladder.sql、rls-policies.sql。已有库先核对 store_identity 只有 platform-knowledge 一条，检查适用的升级阶梯，禁止用 identity.sql 覆盖已有版本。执行适用的 schema-ladder.sql 和最新 rls-policies.sql。此版本绑定仅接受 schema_version 21。
3. 在隔离维护窗口，由具有全库可见性和 DDL 权限的原有 DBA 执行下方命令。连接参数通过受控部署环境传入，命令中的 org-a 替换为获批准的组织 ID。绑定可能扫描所有行并排他锁表，发生锁等待超时应先确认写者均已停机。

```sh
psql -X -v ON_ERROR_STOP=1 -v instance_org=org-a -f packages/platform-knowledge/pg/bind-instance-org.sql
```

脚本逐表检查 28 张受保护表，要求启用并强制 RLS，增加经验证的非空同机构 CHECK，保留现有约束并校验真实表达式。任一混租、空归属、无效约束、机构冲突、错误库或身份版本不符会使整个事务回滚。重复执行相同绑定不会更新任何业务行或更换 ID。新建库仅在业务表全空时可首次生成权威 ID。已有库须有合法的旧 authority_store_meta 或完整的已绑定身份；旧权威 ID 和版本原样迁入只追加的 knowledge_audit_meta，旧表保留。无合法身份、归属不清或混租时保持停写，按独立审批流程核实来源并恢复可信副本；本脚本不拆库、不推断租户、不回填、不重写历史摘要。

## 服务启动与验证

- 正式环境设置 NODE_ENV=production、EC_KNOWLEDGE_INSTANCE_ORG_ID 和指向已绑定库的专用 KNOWLEDGE_PG_URL。采用直接连接方式，省略 storePath。凭据由密钥管理设施注入，禁止写进脚本和日志。
- 连接使用普通登录，继承 ec_knowledge_writer。登录用户和当前角色均须 NOSUPERUSER、NOBYPASSRLS。启用 row_security，默认 schema 为 public，禁止用超管登录后切换角色替代。应用不需要建表权限或审计元表 UPDATE 权限。
- 服务核对库种类、版本、28 张表与 DBA 绑定标记。认证、项目授权完成后，受信宿主仅以主体的组织调用 runInLearningTenant。该方法设置事务局部租户，只接受同步操作。审计写入、验链、导出、锚点与批准恢复操作也必须具备同一机构事务上下文。后台作业和运维入口须由其可信宿主显式绑定。未绑定的路径应保持关闭。
- 在预发布以真实登录依次验证启动、同机构开案、重复投递、跨机构拒绝、并发追加和验链。核验下方结果返回一个平台知识库身份、28 个有效约束、同一个经批准的机构和原权威 ID。验链应同时比对独立保存的库外见证。

```sql
SELECT store_kind, schema_version FROM public.store_identity;
SELECT count(*) FROM pg_catalog.pg_constraint
 WHERE conname='knowledge_instance_org_check' AND convalidated;
SELECT key, value FROM public.knowledge_audit_meta
 WHERE key IN ('audit_instance_org_id','authority_id','authority_schema_version') ORDER BY key;
```

## 恢复与回退

事件和锚点保留旧单值为下限，后续使用追加的 v1 版本键，所有角色共用。库外文件末端按写出批次追加。备份恢复必须带上完整 knowledge_audit_meta、约束、策略、身份表及相关独立见证。恢复后先校验身份、单机构约束和链，再演练下一次正常追加。若独立见证包含库内缺失的记录，暂停写入并按已批准的恢复流程核对，禁止自行清空见证或绕过重设基线审批。

需要回退时停写，保存新版增量及见证证据，把升级前完整备份恢复到隔离实例，配对相应旧程序，对账并按审批重放新增业务后再决定切换。旧程序无法读取新高水位，禁止只替换二进制或手工删除约束、调低水位、改换绑定。
